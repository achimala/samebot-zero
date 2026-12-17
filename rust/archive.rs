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
