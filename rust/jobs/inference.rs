//! One paid, tool-free subcall of a private session. The session's existing
//! spending limit funds both the hosted agent and its generated program.
use super::*;
use tokio::sync::Mutex;

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct Inference {
    instructions: String,
    input: String,
    /// Optional strict JSON Schema encoded as a string.
    schema: Option<String>,
    /// Token budget for reasoning and output together.
    max_output_tokens: u32,
}

pub(super) fn definition() -> Result<Value> {
    Ok(json!({"type":"function","name":"llm",
        "description":"Run a tool-free language model on arbitrary text. Use from code for semantic judgments over separate fragments. Shares the job budget. Use null for plain text or supply a strict JSON Schema as a string.",
        "parameters":contract::output_schema::<Inference>()?}))
}

fn hold(id: &str) -> String {
    format!("hold:{id}")
}

impl Bot {
    pub(super) async fn reserve_session(&self, row: &JobRow, cap: i32) -> Result<i32> {
        let mut tx = self.db.begin().await?;
        sqlx::query!("select 1 as locked from pg_advisory_xact_lock(hashtext('samebot.research'))")
            .fetch_one(&mut *tx)
            .await?;
        let remaining = Self::remaining(Self::ledger(&mut tx).await?, false)?;
        let cents = cap.min((remaining * 100.).floor() as i32);
        ensure!(cents > 0, "research budget exhausted");
        sqlx::query!(
            "insert into samebot.usage(id,channel,model,tokens,usd,research_job)
            values($1,$2,'hosted reservation','{}',$3,$4)",
            hold(&row.id),
            row.channel,
            cents as f64 / 100.,
            row.id
        )
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(cents)
    }

    pub(super) async fn settle_session(
        &self,
        row: &JobRow,
        session: &str,
        usage: &Value,
        cost: f64,
    ) -> Result<()> {
        let mut tx = self.db.begin().await?;
        sqlx::query!(
            "insert into samebot.usage(id,channel,model,tokens,usd,scheduled)
                values($1,$2,'agents',$3,$4,$5) on conflict do nothing",
            session,
            row.channel,
            usage,
            cost,
            row.scheduled
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query!("delete from samebot.usage where id=$1", hold(&row.id))
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    pub(super) async fn release_session(&self, id: &str) -> Result<()> {
        sqlx::query!("delete from samebot.usage where id=$1", hold(id))
            .execute(&self.db)
            .await?;
        Ok(())
    }

    pub(super) async fn clear_answers(&self, job: &str) -> Result<()> {
        sqlx::query!(
            "update samebot.usage set replay=null where research_job=$1 and replay is not null",
            job
        )
        .execute(&self.db)
        .await?;
        Ok(())
    }

    pub(super) async fn infer(
        &self,
        row: &JobRow,
        call: &str,
        args: Value,
        transfer: &Mutex<()>,
        consumed: Option<f64>,
    ) -> Result<Value> {
        let caller = row.caller().context("private calls require a requester")?;
        self.discord.authorize_history(caller).await?;
        let session = row.session.as_deref().context("missing parent")?;
        let key = format!("inference:{session}:{call}");
        if let Some(stored) =
            sqlx::query_scalar!("select replay from samebot.usage where id=$1", key)
                .fetch_optional(&self.db)
                .await?
        {
            let Some(answer) = stored else {
                log(Log::InferenceUnknown, json!({}));
                anyhow::bail!("unconfirmed inference")
            };
            log(Log::InferenceReplayed, json!({}));
            return Ok(json!(answer));
        }
        let consumed = consumed.context("missing hosted spend")?;
        let args = Inference::deserialize(args)?;
        let reader = self.model.reader;
        let mut body = json!({"model":reader.id(),"instructions":args.instructions,"input":args.input,
            "reasoning":{"effort":"low"}});
        if let Some(schema) = args.schema {
            let schema: Value = serde_json::from_str(&schema)?;
            body["text"] = json!({"format":{"type":"json_schema","name":"result","strict":true,"schema":schema}});
        }
        #[derive(Deserialize)]
        struct Count {
            input_tokens: u64,
        }
        let count = self
            .model
            .post("responses/input_tokens")
            .json(&body)
            .send()
            .await?
            .error_for_status()?
            .json::<Count>()
            .await?;
        let estimate = reader.ceiling(count.input_tokens, args.max_output_tokens);
        let held = hold(&row.id);
        {
            // Serialize cap changes only. Counts and paid inference run concurrently.
            let _guard = transfer.lock().await;
            let available = sqlx::query_scalar!("select usd from samebot.usage where id=$1", held)
                .fetch_one(&self.db)
                .await?;
            let limit = ((available - estimate) * 100.).floor() as i32;
            ensure!(
                limit > 0 && limit as f64 > consumed,
                "insufficient research budget"
            );
            // Lower the provider's exposure *before* starting an independent paid call.
            // Losing this acknowledgement can only leave extra funds reserved.
            #[derive(Deserialize)]
            struct Updated {
                spend_control: Spend,
            }
            let adjusted = self
                .agents(Method::POST, &format!("/{session}"))?
                .json(&json!({"spend_control":{"limit":limit}}))
                .send()
                .await?
                .error_for_status()?
                .json::<Updated>()
                .await?;
            ensure!(
                adjusted.spend_control.limit == Some(limit),
                "unconfirmed spending limit"
            );
            let mut tx = self.db.begin().await?;
            sqlx::query!(
                "insert into samebot.usage(id,channel,model,tokens,usd,research_job)
              values($1,$2,$3,'{}',$4,$5)",
                key,
                row.channel,
                reader.id(),
                estimate,
                row.id
            )
            .execute(&mut *tx)
            .await?;
            sqlx::query!(
                "update samebot.usage set usd=usd-$2 where id=$1 and usd>=$2 returning id",
                held,
                estimate
            )
            .fetch_one(&mut *tx)
            .await?;
            tx.commit().await?;
        }
        // Token counting, the provider limit update and the reservation may
        // all wait. Check again at dispatch. If denied, the hosted cap is
        // already lower and no paid request was sent, so drop only this hold.
        if let Err(error) = self.discord.authorize_history(caller).await {
            sqlx::query!("delete from samebot.usage where id=$1", key)
                .execute(&self.db)
                .await?;
            return Err(error);
        }
        body["max_output_tokens"] = json!(args.max_output_tokens);
        body["store"] = json!(false);
        // Single HTTP attempt. On an ambiguous result the existing charge prevents replay.
        log(
            Log::InferenceStarted,
            json!({"model":reader.id(),"tokens":count.input_tokens,"reserved":estimate}),
        );
        let response = self
            .model
            .post("responses")
            .json(&body)
            .send()
            .await?
            .error_for_status()?
            .json::<model::Completion>()
            .await?;
        let cost = reader.price(&response.usage)?;
        let answer = response.completed_text();
        let mut tx = self.db.begin().await?;
        sqlx::query!(
            "update samebot.usage set usd=$2,tokens=$3,replay=$4 where id=$1",
            key,
            cost,
            response.usage,
            answer.as_deref().ok()
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query!(
            "update samebot.usage set usd=usd+$2 where id=$1",
            held,
            estimate - cost
        )
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        log(
            Log::InferenceFinished,
            json!({"usd":cost,"complete":answer.is_ok()}),
        );
        Ok(json!(answer?))
    }
}
