//! Ship a repeatable-read snapshot straight to a private hosted environment.
// Never give generated code credentials, an unrestricted URL or SQL access.
use super::*;
use flate2::{Compression, write::GzEncoder};
use std::io::Write;

impl Bot {
    pub(super) async fn restart_upload(&self, row: &JobRow, session: &str) -> Result<()> {
        // A starting job with a session has not attempted its first turn.
        // Discard any partial files before rebuilding at a new read snapshot.
        self.discard_private(session).await?;
        let mut tx = self.db.begin().await?;
        sqlx::query!(
            "update samebot.jobs set status='queued',session=null,updated=now()
             where id=$1 and status='starting' and session=$2 and environment in ('private','archive') returning id",
            row.id, session
        )
        .fetch_one(&mut *tx)
        .await?;
        sqlx::query!(
            "delete from samebot.usage where research_job=$1 and model='hosted reservation'",
            row.id
        )
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    pub(super) async fn submit_private(
        &self,
        row: &JobRow,
        session: &Created,
        cap: i32,
    ) -> Result<()> {
        // No question, files or caller details until the host confirms isolation.
        let env = session
            .environment
            .as_ref()
            .context("missing hosted environment")?;
        ensure!(
            env.kind == "openai_hosted"
                && env.network.as_ref().is_some_and(|n| n.access == "disabled")
                && session.spend_control.as_ref().and_then(|s| s.limit) == Some(cap)
                && session
                    .expires_after
                    .as_ref()
                    .is_some_and(|e| e.anchor == "last_active_at"
                        && (1..=PRIVATE_MINUTES).contains(&e.minutes)),
            "unconfirmed private session settings"
        );
        if row.environment != Some(Environment::Archive) {
            return self.submit_task(row, &session.id, &row.task).await;
        }
        let caller = row.caller().context("missing archive requester")?;
        let path = format!("/environments/{}", env.id);
        #[derive(Deserialize)]
        struct State {
            status: String,
        }
        let connect = async {
            loop {
                let state = self
                    .agent_endpoint(Method::GET, &path)?
                    .send()
                    .await?
                    .error_for_status()?
                    .json::<State>()
                    .await?;
                match state.status.as_str() {
                    "ready" | "connected" => return Ok(()),
                    "provisioning" | "pending" => {
                        tokio::time::sleep(Duration::from_millis(500)).await
                    }
                    _ => anyhow::bail!("hosted environment unavailable"),
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(100), connect).await??;
        // Each transfer holds an open read transaction and compressed file
        // buffers across network waits. Leave the pool available to the lease,
        // incoming chat and other jobs. Only the export stage needs this lock.
        let transfer = self.snapshot_transfer.lock().await;
        let mut dataset = self.transcript(caller).await?;
        // Keep the question, acknowledgement and later live traffic out of the sample.
        let mut before = Some(row.id.clone());
        let mut count = 0;
        let mut parts = 0;
        let mut gzip = GzEncoder::new(Vec::new(), Compression::fast());
        loop {
            let rows = dataset
                .page(
                    &row.channel,
                    &contract::History::default(),
                    before.as_deref(),
                    1000,
                )
                .await?;
            let done = rows.is_empty();
            if let Some(last) = rows.last() {
                before = Some(last.id.clone());
            }
            count += rows.len();
            for entry in rows {
                serde_json::to_writer(&mut gzip, &entry)?;
                gzip.write_all(b"\n")?;
            }
            // Inline uploads allow 5 MiB. Split the compressed byte stream
            // exactly at the limit, then concatenate in order before decoding.
            if done {
                gzip.try_finish()?;
            }
            const MAX: usize = 5 * 1024 * 1024;
            while gzip.get_ref().len() >= MAX || done && !gzip.get_ref().is_empty() {
                let take = gzip.get_ref().len().min(MAX);
                let data = STANDARD.encode(&gzip.get_ref()[..take]);
                self.discord.authorize_history(caller).await?;
                let file = format!("/workspace/history.gz.part{parts:06}");
                self.agent_endpoint(Method::POST, &format!("{path}/files"))?
                    .json(&json!({"type":"inline","path":file,"data":data}))
                    .send()
                    .await?
                    .error_for_status()?;
                gzip.get_mut().drain(..take);
                parts += 1;
            }
            if done {
                break;
            }
        }
        let coverage = dataset.coverage.clone();
        drop(dataset);
        drop(transfer);
        let text = format!(
            "{}\n\nPrivate channel snapshot in /workspace/history.gz.part* ({} parts). Concatenate in filename order, then gzip-decompress as JSONL, newest first. {} messages before this request. Use Python for exact computations. Cite https://discord.com/channels/{}/{}/MESSAGE_ID. Coverage metadata {}. A null completed timestamp means a partial scan. Counts describe the current Discord walk, which can overlap previously synced data. Later live events may have gaps. Exclusions include nonconversation events, other bots, temporary previews and protected credentials. Empty text can mean a media-only post. Describe the scope accurately.",
            row.task, parts, count, caller.guild, caller.channel.0, coverage
        );
        self.submit_task(row, &session.id, &text).await?;
        log(Log::ArchiveAttached, json!({"rows":count,"parts":parts}));
        Ok(())
    }

    async fn submit_task(&self, row: &JobRow, session: &str, text: &str) -> Result<()> {
        self.discord
            .authorize_history(row.caller().context("missing private requester")?)
            .await?;
        let event = json!({"type":"agent.session.input.message","input":[{
            "role":"user","content":[{"type":"input_text","text":text}]
        }]});
        // Commit the transition *before* the first potentially billable send.
        // A lost acknowledgement after this point must never trigger reupload.
        self.set_job(&row.id, JobState::Running).await?;
        self.agents(Method::POST, &format!("/{session}/events"))?
            .json(&json!({"events":[event]}))
            .send()
            .await?
            .error_for_status()?;
        Ok(())
    }

    pub(super) async fn abort_private(&self, row: &JobRow, session: &str) {
        // Cancellation can be asynchronous. Only release the remaining hold
        // after the provider reports a terminal reading. Deletion makes the
        // session's spend inaccessible, so do this first, even on access loss.
        let reconcile = async {
            let path = format!("/{session}");
            let mut info = self.agent_get::<Session>(&path).await?;
            if info.active() {
                self.cancel_private(&path).await?;
                for seconds in RECHECK_SECONDS {
                    tokio::time::sleep(Duration::from_secs(seconds)).await;
                    info = self.agent_get(&path).await?;
                    if !info.active() {
                        break;
                    }
                }
            }
            ensure!(!info.active(), "private cancellation unconfirmed");
            if info.status == AgentState::Idle && sqlx::query_scalar!(
                r#"select exists (select from samebot.jobs where id=$1 and status='starting' and session=$2 and environment in ('private','archive')) as "unsent!""#,
                row.id,session
            ).fetch_one(&self.db).await? {
                return self.release_session(&row.id).await;
            }
            let cents = info
                .spend_control
                .and_then(|s| s.consumed)
                .context("missing private spend")?;
            self.settle_session(row, session, &info.usage, cents / 100.)
                .await
        };
        optional(Log::PrivateCleanupFailed, reconcile.await);
        optional(
            Log::PrivateCleanupFailed,
            self.discard_private(session).await,
        );
    }

    async fn cancel_private(&self, path: &str) -> Result<()> {
        self.agents(Method::POST, &format!("{path}/events"))?
            .json(&json!({"events":[{"type":"agent.session.input.cancel"}]}))
            .send()
            .await?
            .error_for_status()?;
        Ok(())
    }

    pub(super) async fn discard_private(&self, session: &str) -> Result<()> {
        let path = format!("/{session}");
        let delete = || async {
            self.agents(Method::DELETE, &path)?
                .send()
                .await
                .map_err(anyhow::Error::from)
        };
        let mut r = delete().await?;
        if r.status() == reqwest::StatusCode::CONFLICT {
            self.cancel_private(&path).await?;
            // Cancellation is asynchronous. DELETE is safe to repeat
            // until the provider observes the turn stopping.
            for seconds in RECHECK_SECONDS {
                tokio::time::sleep(Duration::from_secs(seconds)).await;
                r = delete().await?;
                if r.status() != reqwest::StatusCode::CONFLICT {
                    break;
                }
            }
        }
        if r.status() != reqwest::StatusCode::NOT_FOUND {
            r.error_for_status()?;
        }
        Ok(())
    }
}
