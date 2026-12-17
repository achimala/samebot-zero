//! A checkpoint denotes a contiguous walk of Discord's raw pages, never a
//! count of matches or of rows that happened to survive our message filters.
use super::*;
use contract::{Caller, ChannelId, UserId};
impl Bot {
    pub(crate) async fn archive_page(&self, ch: &str) -> Result<bool> {
        let cursor = sqlx::query_scalar!(
            "select before_id from samebot.history_sync where channel=$1",
            ch
        )
        .fetch_optional(&self.db)
        .await?
        .flatten();
        let caller = Caller {
            channel: ChannelId(ch),
            user: UserId(&self.discord.id),
            guild: &self.guild,
        };
        // Verify guild and permissions before opening the walk. An empty page
        // without READ_MESSAGE_HISTORY must never be taken as end of history.
        if cursor.is_none() {
            self.discord.authorize_history(caller).await?;
        }
        let mut path = format!("/channels/{ch}/messages?limit=100");
        if let Some(before) = &cursor {
            history::id(before)?;
            path.push_str(&format!("&before={before}"));
        }
        let raw: Vec<Value> = self.discord.get(&path).await?;
        ensure!(raw.len() <= 100, "oversized Discord page");
        let done = raw.is_empty();
        if done {
            self.discord.authorize_history(caller).await?;
        }
        let mut ids = Vec::with_capacity(raw.len());
        let mut messages = Vec::new();
        let mut removed = Vec::new();
        let mut last = cursor
            .as_deref()
            .map(history::id)
            .transpose()?
            .unwrap_or(u64::MAX);
        for value in raw {
            let redacted = value.to_string().contains("sk-ant-");
            let m = wire::Message::deserialize(value)?;
            let key = history::id(&m.id)?;
            ensure!(
                key < last
                    && m.channel_id == ch
                    && (m.guild_id.is_empty() || m.guild_id == self.guild),
                "unexpected archive page"
            );
            last = key;
            ids.push(m.id.clone());
            if redacted {
                removed.push(m.id);
                continue;
            }
            if !input::retain(&m, &self.discord.id) {
                continue;
            }
            ensure!(
                m.timestamp.is_some() && tools::snowflake(&m.author.id),
                "incomplete message"
            );
            messages.push(m);
        }
        let before = ids.last();
        // Reconcile missed deletes only after Discord confirms each missing ID.
        // A truncated or filtered page cannot itself authorize deletion.
        let missing = sqlx::query_scalar!(
            "select id from samebot.chat where channel=$1 and author_id is not null
            and lpad(id,20,'0')>=coalesce(lpad($2,20,'0'),'')
            and lpad(id,20,'0')<coalesce(lpad($3,20,'0'),'99999999999999999999')
            and not (id=any($4))",
            ch,
            before,
            cursor,
            &ids
        )
        .fetch_all(&self.db)
        .await?;
        for id in missing {
            if self.discord.message(ch, &id).await?.is_none() {
                removed.push(id);
            }
        }
        let edited: Vec<_> = messages
            .iter()
            .filter(|m| m.edited_timestamp.is_some())
            .map(|m| m.id.clone())
            .collect();
        let rows: Vec<_> = messages
            .iter()
            .rev()
            .map(|m| self.row(m, m.content.clone()))
            .collect();
        let mut tx = self.db.begin().await?;
        Self::save_messages(&mut tx, ch, &rows, false).await?;
        if !edited.is_empty() {
            Self::forget_previews(&mut tx, ch, &edited).await?;
        }
        if !removed.is_empty() {
            Self::erase(&mut tx, ch, &removed).await?;
        }
        let scanned = ids.len() as i64;
        let excluded = scanned - rows.len() as i64;
        let saved=sqlx::query!("insert into samebot.history_sync as h(channel,newest_id,before_id,last_page,completed,scanned,excluded)
          values($1,$2,$3,now(),case when $4 then now() end,$5,$6)
          on conflict(channel) do update set
            newest_id=case when h.before_id is null then excluded.newest_id else h.newest_id end,
            started=case when h.before_id is null then now() else h.started end,
            scanned=case when h.before_id is null then 0 else h.scanned end+excluded.scanned,
            excluded=case when h.before_id is null then 0 else h.excluded end+excluded.excluded,
            before_id=excluded.before_id,completed=excluded.completed,last_page=now()
          where h.before_id is not distinct from $7 returning scanned,excluded",
          ch,ids.first(),before,done,scanned,excluded,cursor).fetch_one(&mut *tx).await?;
        tx.commit().await?;
        if done {
            log(
                Log::ArchiveComplete,
                json!({"scanned":saved.scanned,"excluded":saved.excluded}),
            );
        }
        Ok(!done)
    }
}

// The same keyset reader feeds a single tool result and the entire hosted file.
// Hold one read snapshot so concurrent edits and imports cannot shift pages.
pub struct Transcript {
    tx: sqlx::Transaction<'static, sqlx::Postgres>,
    pub coverage: Value,
}

#[derive(serde::Serialize)]
pub struct Entry {
    pub id: String,
    timestamp: String,
    author_id: String,
    author: String,
    content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    reply_to: Option<String>,
}

impl Transcript {
    pub async fn page(
        &mut self,
        ch: &str,
        filters: &contract::History,
        before: Option<&str>,
        limit: i64,
    ) -> Result<Vec<Entry>> {
        let min = filters
            .start
            .as_deref()
            .map(history::boundary)
            .transpose()?
            .unwrap_or(0);
        let max = filters
            .end
            .as_deref()
            .map(history::boundary)
            .transpose()?
            .unwrap_or(u64::MAX);
        let min = match filters.after.as_deref() {
            Some(id) => min.max(history::id(id)?.saturating_add(1)),
            None => min,
        };
        let max = match before {
            Some(id) => max.min(history::id(id)?),
            None => max,
        };
        if let Some(id) = &filters.author_id {
            history::id(id)?;
        }
        let query = filters.query.as_deref().filter(|v| !v.trim().is_empty());
        Ok(sqlx::query_as!(Entry,r#"select id,author,author_id as "author_id!",
            to_char(created at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "timestamp!",
            coalesce(original,body) as "content!",reply_id as reply_to
            from samebot.chat where channel=$1 and author_id is not null
            and lpad(id,20,'0')>=lpad($2,20,'0') and lpad(id,20,'0')<lpad($3,20,'0')
            and ($4::text is null or author_id=$4)
            and ($5::text is null or to_tsvector('simple',body) @@ websearch_to_tsquery('simple',$5))
            order by lpad(id,20,'0') desc limit $6"#,
            ch,min.to_string(),max.to_string(),filters.author_id,query,limit)
            .fetch_all(&mut *self.tx).await?)
    }
}

impl Bot {
    pub fn archived(&self, ch: &str) -> bool {
        self.archive.iter().any(|id| id == ch)
    }

    pub async fn transcript(&self, caller: Caller<'_>) -> Result<Transcript> {
        let ch = caller.channel.0;
        ensure!(
            self.archived(ch) && caller.guild == self.guild && self.origin == Origin::Chat,
            "archive unavailable"
        );
        self.discord.authorize_history(caller).await?;
        let mut tx = self.db.begin().await?;
        sqlx::query!("set transaction isolation level repeatable read, read only")
            .execute(&mut *tx)
            .await?;
        let scan=sqlx::query!("select newest_id,before_id,started::text,completed::text,last_page::text,scanned,excluded
            from samebot.history_sync where channel=$1",ch).fetch_optional(&mut *tx).await?;
        let coverage = match scan {
            Some(s) => json!({"newest_scanned":s.newest_id,"oldest_page_cursor":s.before_id,
                "started":s.started,"last_page":s.last_page,"completed":s.completed,"raw_messages":s.scanned,"excluded":s.excluded}),
            None => json!({"completed":null,"raw_messages":0}),
        };
        Ok(Transcript { tx, coverage })
    }

    pub async fn read_history(
        &self,
        caller: Caller<'_>,
        filters: &contract::History,
    ) -> Result<Value> {
        let mut transcript = self.transcript(caller).await?;
        let mut rows = transcript
            .page(caller.channel.0, filters, filters.before.as_deref(), 101)
            .await?;
        // Bound each model input, never the number of pages that can be read.
        let mut bytes = 0;
        let take = rows
            .iter()
            .take(100)
            .take_while(|row| {
                let first = bytes == 0;
                bytes += row.content.len() + row.author.len() + row.id.len();
                first || bytes <= 24000
            })
            .count();
        let more = rows.len() > take;
        rows.truncate(take);
        let next = rows.last().filter(|_| more).map(|r| r.id.as_str());
        Ok(json!({"messages":rows,"next_before":next,"coverage":transcript.coverage}))
    }
}
