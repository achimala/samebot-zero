use super::*;
use sqlx::Row;
impl Bot {
    pub async fn ingest(&self, kind: &str, data: Value) -> Result<()> {
        let guild = s(&data, "guild_id");
        if (!guild.is_empty()
            && guild != self.guild
            && !(guild == self.emoji_guild
                && kind == "INTERACTION_CREATE"
                && s(&data["data"], "custom_id").starts_with("emoji:")))
            || data["author"]["bot"] == true
            || s(&data, "user_id") == self.discord.id
        {
            return Ok(());
        }
        if kind == "MESSAGE_REACTION_ADD"
            && (data["emoji"]["name"] != "🤖" || data["member"]["user"]["bot"] == true)
        {
            return Ok(());
        }
        let channel = s(&data, "channel_id");
        // Never persist pasted Claude keys, even inside a referenced message or a modal.
        if data.to_string().contains("sk-ant-") {
            if kind == "MESSAGE_CREATE" && !channel.is_empty() {
                self.discord.api(reqwest::Method::POST,&format!("/channels/{channel}/messages"),
                    json!({"content":"That looks like a Claude credential. Delete it, revoke it in Console and use /coding with a new key."})).await?;
            }
            return Ok(());
        }
        if kind == "INTERACTION_CREATE" {
            if data["data"]["custom_id"] == "image:edit" {
                return self.discord.edit_form(&data).await;
            }
            self.discord.acknowledge(&data).await?;
        }
        let id = if kind == "MESSAGE_REACTION_ADD" {
            format!(
                "{}:{}:{}",
                s(&data, "message_id"),
                s(&data, "user_id"),
                data["emoji"]
            )
        } else {
            s(&data, "id").to_owned()
        };
        if id.is_empty() || channel.is_empty() {
            return Ok(());
        }
        sqlx::query("insert into samebot.events(id,channel,kind,data) values ($1,$2,$3,$4) on conflict do nothing").bind(&id).bind(channel).bind(kind).bind(&data).execute(&self.db).await?;
        self.queued.notify_one();
        Ok(())
    }
    pub async fn record(&self, id: &str, channel: &str, author: &str, body: &str) -> Result<()> {
        sqlx::query("insert into samebot.chat(id,channel,author,body) values ($1,$2,$3,$4) on conflict do nothing").bind(id).bind(channel).bind(author).bind(body).execute(&self.db).await?;
        Ok(())
    }
    // One process holds the deployment lock. Claim just the oldest event per channel.
    pub async fn dispatch(self) {
        if let Err(e) = self.run_queue().await {
            log(50, "queue stopped", json!({"error":e.to_string()}));
            std::process::exit(1)
        }
    }
    async fn run_queue(&self) -> Result<()> {
        sqlx::query("update samebot.events set state='queued' where state='running'")
            .execute(&self.db)
            .await?;
        let mut tasks = tokio::task::JoinSet::new();
        loop {
            while let Some(done) = tasks.try_join_next() {
                done??;
            }
            if tasks.len() < 16 {
                let rows = sqlx::query(
                    "update samebot.events set state='running', updated=now()
                     where seq in (
                         select e.seq from samebot.events e
                         where e.state='queued' and not exists (
                             select 1 from samebot.events x
                             where x.channel=e.channel and x.seq<e.seq
                                 and x.state in ('running','queued')
                         ) order by e.seq limit $1
                     ) returning *",
                )
                .bind((16 - tasks.len()) as i64)
                .fetch_all(&self.db)
                .await?;
                for row in rows {
                    let bot = self.clone();
                    tasks.spawn(async move {
                        let id: &str = row.get("id");
                        let channel: &str = row.get("channel");
                        let result = bot
                            .process(id, channel, row.get("kind"), row.get("data"))
                            .await;
                        let state = if let Err(e) = result {
                            log(
                                50,
                                "event failed",
                                json!({"id":id,"error":format!("{e:#}")}),
                            );
                            "failed"
                        } else {
                            "done"
                        };
                        sqlx::query("with cleared as (delete from samebot.turns where id=$1) update samebot.events set state=$2,updated=now(),data='{}' where id=$1")
                            .bind(id)
                            .bind(state)
                            .execute(&bot.db)
                            .await?;
                        Ok::<_, anyhow::Error>(())
                    });
                }
            }
            tokio::select! {
                _=self.queued.notified()=>{},
                Some(done)=tasks.join_next(), if !tasks.is_empty()=>done??,
                _=tokio::time::sleep(Duration::from_millis(if self.test {200} else {5000}))=>{}
            }
        }
    }
}

impl Bot {
    // Reserve before executing a non-repeatable action. A missing result after
    // restart is ambiguous, so surface it instead of issuing a second request.
    pub async fn once<F>(&self, key: &str, action: F) -> Result<Value>
    where
        F: std::future::Future<Output = Result<Value>>,
    {
        let inserted =
            sqlx::query("insert into samebot.actions(id) values($1) on conflict do nothing")
                .bind(key)
                .execute(&self.db)
                .await?
                .rows_affected();
        if inserted == 0 {
            return sqlx::query_scalar::<_, Option<Value>>(
                "select result from samebot.actions where id=$1",
            )
            .bind(key)
            .fetch_one(&self.db)
            .await?
            .context("previous action interrupted, check before retry");
        }
        let result = action.await?;
        sqlx::query("update samebot.actions set result=$2 where id=$1")
            .bind(key)
            .bind(&result)
            .execute(&self.db)
            .await?;
        Ok(result)
    }
}
