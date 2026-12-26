use super::*;
use futures_util::FutureExt;

#[derive(Debug)]
pub struct Unconfirmed;
impl std::fmt::Display for Unconfirmed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("action outcome unknown, check before retrying")
    }
}

impl Bot {
    pub async fn ingest(&self, kind: EventKind, data: Value) -> Result<()> {
        // Inspect the entire original payload, including nested references and modal fields.
        let sensitive = data.to_string().contains("sk-ant-");
        let allowed = |guild: &str| guild.is_empty() || guild == self.guild;
        let (channel, id) = match kind {
            EventKind::MessageUpdate | EventKind::MessageDelete | EventKind::MessageDeleteBulk => {
                // Queue only IDs. Updates may be partial, contain secrets or be stale.
                #[derive(Deserialize)]
                struct Change {
                    channel_id: String,
                    #[serde(default)]
                    guild_id: String,
                    id: Option<String>,
                    ids: Option<Vec<String>>,
                }
                let change = Change::deserialize(data)?;
                if !allowed(&change.guild_id) || !tools::snowflake(&change.channel_id) {
                    return Ok(());
                }
                let payload = match kind {
                    EventKind::MessageDeleteBulk => json!(change.ids.context("missing ids")?),
                    EventKind::MessageDelete => json!([change.id.context("missing id")?]),
                    _ => json!(change.id.context("missing id")?),
                };
                let id = sqlx::query_scalar!(r#"select gen_random_uuid()::text as "value!""#)
                    .fetch_one(&self.db)
                    .await?;
                return self
                    .queue_event(kind, &id, &change.channel_id, payload)
                    .await;
            }
            EventKind::MessageCreate => {
                let m = wire::Message::deserialize(&data)?;
                if m.author.bot || !allowed(&m.guild_id) {
                    return Ok(());
                }
                if sensitive {
                    let channel = m.channel_id;
                    self.discord.api(reqwest::Method::POST,&format!("/channels/{channel}/messages"),
                        json!({"content":"That looks like a Claude credential. Delete it, revoke it in Console and use /coding with a new key."})).await?;
                    return Ok(());
                }
                (m.channel_id, m.id)
            }
            EventKind::MessageReactionAdd if !sensitive => {
                let m = wire::Reaction::deserialize(&data)?;
                if !allowed(&m.guild_id)
                    || !tools::snowflake(&m.channel_id)
                    || !tools::snowflake(&m.message_id)
                    || !tools::snowflake(&m.user_id)
                    || m.user_id == self.discord.id
                    || m.member.as_ref().is_some_and(|mem| mem.user.bot)
                {
                    return Ok(());
                }
                self.record_reaction(&m).await?;
                if m.emoji.name.as_deref() != Some("🤖") {
                    return Ok(());
                }
                // Only in-flight duplicates share a preview. Later reactions get a new action key.
                let id = sqlx::query_scalar!(r#"select gen_random_uuid()::text as "value!""#)
                    .fetch_one(&self.db)
                    .await?;
                (m.channel_id, id)
            }
            EventKind::MessageReactionRemove => {
                let m = wire::Reaction::deserialize(&data)?;
                if allowed(&m.guild_id)
                    && tools::snowflake(&m.channel_id)
                    && tools::snowflake(&m.message_id)
                    && tools::snowflake(&m.user_id)
                {
                    self.remove_reaction(&m).await?;
                }
                return Ok(());
            }
            EventKind::MessageReactionRemoveEmoji => {
                let m = wire::ReactionRemoveEmoji::deserialize(&data)?;
                if allowed(&m.guild_id)
                    && tools::snowflake(&m.channel_id)
                    && tools::snowflake(&m.message_id)
                {
                    self.remove_reaction_emoji(&m).await?;
                }
                return Ok(());
            }
            EventKind::MessageReactionRemoveAll => {
                let m = wire::ReactionRemoveAll::deserialize(&data)?;
                if allowed(&m.guild_id)
                    && tools::snowflake(&m.channel_id)
                    && tools::snowflake(&m.message_id)
                {
                    self.remove_all_reactions(&m).await?;
                }
                return Ok(());
            }
            EventKind::InteractionCreate if !sensitive => {
                let v = wire::Interaction::deserialize(&data)?;
                let media = v.guild_id == self.emoji_guild
                    && discord::media_interaction(v.data.name, &v.data.custom_id);
                if !(allowed(&v.guild_id) || media) || self.discord.show_media_form(&v).await? {
                    return Ok(());
                }
                self.discord.acknowledge(&v).await?;
                (v.channel_id, v.id)
            }
            _ => return Ok(()),
        };
        self.queue_event(kind, &id, &channel, data).await
    }
    pub async fn queue_event(
        &self,
        kind: EventKind,
        id: &str,
        channel: &str,
        data: Value,
    ) -> Result<()> {
        if id.is_empty() || channel.is_empty() {
            return Ok(());
        }
        sqlx::query!("insert into samebot.events(id,channel,kind,data)
            select $1,$2,$3,$4::jsonb where $3 <> 'MESSAGE_REACTION_ADD' or not exists (
                select from samebot.events where channel=$2 and kind=$3 and state in ('queued','running')
                    and data->>'message_id'=$4::jsonb->>'message_id'
            ) on conflict do nothing",id,channel,kind as EventKind,&data).execute(&self.db).await?;
        self.queued.notify_one();
        Ok(())
    }
    // One process holds the deployment lock. Claim just the oldest event per channel.
    pub async fn dispatch(self) {
        let delay = Duration::from_millis(if self.test { 200 } else { 5000 });
        let mut tasks = tokio::task::JoinSet::new();
        let mut recover = true;
        loop {
            // A lost claim response can leave rows running without a handler.
            // Drain known handlers before reclaiming any outstanding rows.
            if recover && tasks.is_empty() {
                if let Err(e) =
                    sqlx::query!("update samebot.events set state='queued' where state='running'")
                        .execute(&self.db)
                        .await
                {
                    log(Log::QueueRecoveryFailed, json!({"error":e.to_string()}));
                    tokio::time::sleep(delay).await;
                    continue;
                }
                recover = false;
            }
            if !recover && tasks.len() < 16 {
                let rows = match sqlx::query!(r#"with active as (
                        select distinct on (channel) seq,state from samebot.events
                        where state in ('running','queued')
                          and not ($2 and state='queued' and kind='WAKE' and data @> '{"proactive":true}')
                        order by channel, (state='running') desc, seq
                     )
                     update samebot.events set state='running', updated=now()
                     where seq in (select seq from active where state='queued' order by seq limit $1)
                     returning id,channel,kind,data"#,(16 - tasks.len()) as i64,automation::quiet(self.clock()))
                .fetch_all(&self.db).await {
                    Ok(rows) => rows,
                    Err(e) => {
                        recover=true;
                        log(Log::QueueClaimFailed,json!({"error":e.to_string()}));
                        tokio::time::sleep(delay).await;
                        continue;
                    }
                };
                for row in rows {
                    let bot = self.clone();
                    let db = self.db.clone();
                    tasks.spawn(async move {
                        let id = &row.id;
                        let process = bot.process(id, &row.channel, &row.kind, row.data);
                        let result = std::panic::AssertUnwindSafe(process).catch_unwind().await
                            .unwrap_or_else(|_| Err(anyhow::anyhow!("event handler panicked")));
                        let state = if let Err(e) = result {
                            log(Log::EventFailed,json!({"id":id,"error":e.to_string()}));
                            "failed"
                        } else {
                            "done"
                        };
                        // Retry only the receipt. The handler may already have posted or spent money.
                        while let Err(e) = sqlx::query!("with cleared as (delete from samebot.turns where id=$1) update samebot.events set state=$2,updated=now(),data='{}' where id=$1",id,state)
                            .execute(&db).await {
                            log(Log::EventCompletionFailed,json!({"id":id,"error":e.to_string()}));
                            tokio::time::sleep(delay).await;
                        }
                    });
                }
            }
            tokio::select! {
                _=self.queued.notified()=>{},
                Some(done)=tasks.join_next()=>if let Err(e) = done {
                    log(Log::EventFailed,json!({"error":e.to_string()}));
                    recover=true;
                },
                _=tokio::time::sleep(delay)=>{}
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
        let inserted = sqlx::query!(
            "insert into samebot.actions(id) values($1) on conflict do nothing",
            key
        )
        .execute(&self.db)
        .await?
        .rows_affected();
        if inserted == 0 {
            return sqlx::query_scalar!("select result from samebot.actions where id=$1", key)
                .fetch_one(&self.db)
                .await
                .context(Unconfirmed)?
                .context(Unconfirmed);
        }
        let result = match action.await {
            // A lost response does not prove the remote write failed.
            Err(e)
                if e.downcast_ref::<reqwest::Error>().is_some_and(|e| {
                    !e.is_connect()
                        && (e.is_timeout()
                            || e.is_body()
                            || e.is_decode()
                            || e.is_request()
                            || e.status().is_some_and(|s| s.is_server_error()))
                }) =>
            {
                return Err(e.context(Unconfirmed));
            }
            result => result?,
        };
        let saved = sqlx::query!(
            "update samebot.actions set result=$2 where id=$1",
            key,
            &result
        )
        .execute(&self.db)
        .await
        .context(Unconfirmed)?;
        (saved.rows_affected() == 1)
            .then_some(result)
            .context(Unconfirmed)
    }
}
