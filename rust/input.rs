//! Discord history as seen by the chat model. Keep display text out of identity checks.
use super::*;
use reqwest::Method;
use wire::{Message, Named};
#[derive(Deserialize, Default)]
struct ChannelInfo {
    name: Option<String>,
    #[serde(default)]
    guild_id: String,
    parent_id: Option<String>,
    #[serde(rename = "type")]
    kind: u8,
    #[serde(default)]
    recipients: Vec<wire::User>,
}
#[derive(Deserialize)]
struct Guild {
    roles: Vec<Named>,
}
fn history_messages(raw: Value) -> Result<Vec<Message>> {
    let Value::Array(rows) = raw else {
        anyhow::bail!("expected Discord messages")
    };
    rows.into_iter()
        .filter(|row| !row.to_string().contains("sk-ant-"))
        .map(|row| Ok(serde_json::from_value(row)?))
        .collect()
}

#[derive(Clone)]
pub struct Channel {
    pub label: String,
    pub guild_id: String,
    pub seed: String,
    pub parent: Option<String>,
}

#[derive(serde::Serialize)]
pub(crate) struct MessageRow<'a> {
    author_id: &'a str,
    original: Option<&'a str>,
    reply_id: Option<&'a str>,
    edited: Option<&'a str>,
    id: &'a str,
    author: &'a str,
    body: String,
    created: Option<&'a str>,
    images: Vec<String>,
    reply: String,
}

pub fn regular(v: &Message) -> bool {
    matches!(v.kind, 0 | 19 | 20 | 23)
}
pub(crate) fn retain(m: &Message, bot: &str) -> bool {
    regular(m)
        && (!m.author.bot
            || m.author.id == bot
                && !m.content.starts_with("**:")
                && (!m.content.is_empty() || discord::image_attachment(m).is_some()))
}
fn age(seconds: f64) -> String {
    let n = seconds.round() as i64;
    match n {
        ..10 => "just now".into(),
        10..60 => format!("{n}s ago"),
        60..3600 => format!("{}m ago", (n + 30) / 60),
        3600..172800 => format!("{}h ago", (n + 1800) / 3600),
        _ => format!("{}d ago", (n + 43200) / 86400),
    }
}
#[derive(Deserialize)]
pub struct ReactionEntry {
    pub emoji: String,
    pub author: String,
}

fn format_reactions(reactions: &[ReactionEntry]) -> String {
    let mut groups: Vec<(&str, Vec<&str>)> = Vec::new();
    for entry in reactions {
        if let Some((_, authors)) = groups.iter_mut().find(|(emoji, _)| *emoji == entry.emoji) {
            if !authors.contains(&entry.author.as_str()) {
                authors.push(&entry.author);
            }
        } else {
            groups.push((&entry.emoji, vec![&entry.author]));
        }
    }
    groups
        .into_iter()
        .map(|(emoji, authors)| format!("{emoji} {}", authors.join(", ")))
        .collect::<Vec<_>>()
        .join("; ")
}

fn line(
    id: &str,
    who: &str,
    body: &str,
    seconds: f64,
    reply: &str,
    images: &[String],
    reactions: &[ReactionEntry],
) -> String {
    let author = if who == "samebot" {
        "samebot (you)"
    } else {
        who
    };
    let mut text = format!("[msg {id}] [{}] {author}: {body}", age(seconds));
    if !reply.is_empty() {
        text.push_str(&format!("\n  (replying to {reply})"))
    }
    for url in images {
        text.push_str(&format!("\n  (image: {url})"));
    }
    if !reactions.is_empty() {
        text.push_str(&format!("\n  (reactions: {})", format_reactions(reactions)));
    }
    text
}
fn reply_to(v: &Message, bot: &str) -> String {
    let Some(reference) = &v.message_reference else {
        return String::new();
    };
    let Some(id) = &reference.message_id else {
        return String::new();
    };
    if id.is_empty()
        || reference
            .channel_id
            .as_ref()
            .is_some_and(|ch| ch != &v.channel_id)
    {
        return String::new();
    }
    let Some(m) = &v.referenced_message else {
        return format!("[msg {id}] by someone");
    };
    let author = if m.author.id == bot {
        "samebot (you)"
    } else {
        m.author.display()
    };
    let body = m.content.split_whitespace().collect::<Vec<_>>().join(" ");
    if body.is_empty() {
        return format!(
            "[msg {id}] by {}",
            if author.is_empty() { "someone" } else { author }
        );
    }
    let cut = if body.chars().count() > 80 {
        format!("{}…", clip(&body, 80))
    } else {
        body
    };
    format!("[msg {id}] {author}: \"{cut}\"")
}
pub struct HistoryRow {
    pub seq: i64,
    pub id: String,
    pub author: String,
    pub body: String,
    pub images: sqlx::types::Json<Vec<String>>,
    pub reactions: sqlx::types::Json<Vec<ReactionEntry>>,
    pub reply: String,
    pub seconds: f64,
    pub day: String,
}
pub fn history_line(r: &HistoryRow) -> String {
    line(
        &r.id,
        &r.author,
        &r.body,
        r.seconds,
        &r.reply,
        &r.images,
        &r.reactions,
    )
}
fn enriched(v: &Message) -> String {
    let mut text = v.content.trim().to_string();
    for u in &v.mentions {
        let id = &u.id;
        let name = format!(
            "@{}",
            u.member
                .as_ref()
                .and_then(|m| m.nick.as_deref())
                .unwrap_or_else(|| u.display())
        );
        text = text
            .replace(&format!("<@{id}>"), &name)
            .replace(&format!("<@!{id}>"), &name);
    }
    for c in &v.mention_channels {
        text = text.replace(&format!("<#{}>", c.id), &format!("#{}", c.name));
    }
    if text.is_empty() {
        "(silent)".into()
    } else {
        text
    }
}
impl Bot {
    pub async fn fill_reply(&self, ch: &str, v: &mut Message) {
        let Some(target) = &v.message_reference else {
            return;
        };
        if target.channel_id.as_deref().is_some_and(|id| id != ch) {
            v.referenced_message = None;
            return;
        }
        if v.referenced_message.is_none()
            && let Some(id) = target
                .message_id
                .as_deref()
                .filter(|id| crate::tools::snowflake(id))
        {
            v.referenced_message =
                optional(Log::ReplyLookupFailed, self.discord.message(ch, id).await)
                    .flatten()
                    .map(Box::new);
        }
    }
    async fn message_row<'a>(&self, v: &'a Message) -> MessageRow<'a> {
        let mut text = enriched(v);
        let guild = v.guild_id.as_str();
        if guild == self.guild
            && text.contains("<#")
            && let Some(list) = optional(
                Log::ChannelLookupFailed,
                self.discord
                    .get::<Vec<Named>>(&format!("/guilds/{guild}/channels"))
                    .await,
            )
        {
            for c in list {
                text = text.replace(&format!("<#{}>", c.id), &format!("#{}", c.name));
            }
        }
        if guild == self.guild
            && text.contains("<@&")
            && let Some(g) = optional(
                Log::ChannelLookupFailed,
                self.discord.get::<Guild>(&format!("/guilds/{guild}")).await,
            )
        {
            for role in g.roles {
                text = text.replace(
                    &format!("<@&{}>", role.id),
                    &format!("@{}", role.name.trim_start_matches('@')),
                );
            }
        }
        self.row(v, text)
    }

    pub(crate) fn row<'a>(&self, v: &'a Message, text: String) -> MessageRow<'a> {
        let reply_id = v
            .message_reference
            .as_ref()
            .filter(|r| r.channel_id.as_ref().is_none_or(|ch| ch == &v.channel_id))
            .and_then(|r| r.message_id.as_deref());
        MessageRow {
            id: &v.id,
            author: if v.author.id == self.discord.id {
                "samebot"
            } else {
                v.author.display()
            },
            author_id: &v.author.id,
            original: (v.content != text).then_some(&v.content),
            reply_id,
            edited: v.edited_timestamp.as_deref(),
            body: text,
            created: v.timestamp.as_deref(),
            images: v
                .attachments
                .iter()
                .filter(|a| a.image())
                .map(|a| a.url.clone())
                .collect(),
            reply: reply_to(v, &self.discord.id),
        }
    }
    async fn write_messages(&self, ch: &str, rows: &[MessageRow<'_>]) -> sqlx::Result<()> {
        Self::save_messages(&mut *self.db.acquire().await?, ch, rows, true).await
    }

    pub(crate) async fn save_messages(
        db: &mut sqlx::PgConnection,
        ch: &str,
        rows: &[MessageRow<'_>],
        live: bool,
    ) -> sqlx::Result<()> {
        // REST can see a whole backlog before gateway events drain. On the
        // first live observation, take the live insertion sequence for memory
        // even if REST already has a newer edit. Never move an existing live
        // row across the summary cursor or revive a tombstone.
        sqlx::query!("insert into samebot.chat as c
            (id,channel,author,author_id,body,original,created,edited,images,reply_id,reply,origin)
            select m->>'id',$1,m->>'author',m->>'author_id',m->>'body',m->>'original',
              coalesce((m->>'created')::timestamptz,now()),(m->>'edited')::timestamptz,m->'images',m->>'reply_id',
              case when $3 and not exists(select from samebot.chat where id=m->>'reply_id' and (origin='deleted' or edited is not null))
                then m->>'reply' else '' end,
              case when $3 then 'live' else 'history' end
            from jsonb_array_elements($2) with ordinality as page(m,position) order by position
            on conflict(id) do update set
              seq=case when $3 and c.origin='history' then excluded.seq else c.seq end,
              (author,author_id,body,original,created,edited,images,reply_id,reply)=(
                select m.author,m.author_id,m.body,m.original,m.created,m.edited,m.images,m.reply_id,
                       case when $3 then m.reply else c.reply end
                from (select (case when c.edited>coalesce(excluded.edited,'-infinity') then c else excluded end).*) m),
              origin=case when $3 then 'live' else c.origin end
            where c.channel=excluded.channel and c.origin<>'deleted'
              and (($3 and c.origin='history') or (
                (c.edited is null or excluded.edited>=c.edited)
                and ($3 or c.author_id is null or excluded.edited>coalesce(c.edited,'-infinity'))
                and (c.author,c.author_id,c.body,c.original,c.edited,c.images,c.reply_id,c.reply)
                 is distinct from (excluded.author,excluded.author_id,excluded.body,excluded.original,excluded.edited,excluded.images,excluded.reply_id,excluded.reply)))",
            ch,serde_json::to_value(rows).map_err(|e|sqlx::Error::Encode(e.into()))?,live)
            .execute(db).await?;
        Ok(())
    }

    pub(crate) async fn erase_messages(&self, ch: &str, ids: &[String]) -> Result<()> {
        ensure!(
            ids.iter().all(|id| tools::snowflake(id)),
            "invalid deleted message id"
        );
        let mut tx = self.db.begin().await?;
        Self::erase(&mut tx, ch, ids).await?;
        tx.commit().await?;
        Ok(())
    }

    pub(crate) async fn erase(db: &mut sqlx::PgConnection, ch: &str, ids: &[String]) -> Result<()> {
        sqlx::query!("insert into samebot.chat as c (channel,id,author,body,origin)
            select distinct $1::text,id,'','','deleted' from unnest($2::text[]) as t(id)
            on conflict(id) do update set origin='deleted',author='',body='',original=null,author_id=null,
              edited=null,images='[]',reply_id=null,reply=''
            where c.channel=excluded.channel and c.origin<>'deleted'",ch,ids)
            .execute(&mut *db).await?;
        sqlx::query!(
            "delete from samebot.reactions where channel=$1 and message_id=any($2)",
            ch,
            ids
        )
        .execute(&mut *db)
        .await?;
        Self::forget_previews(db, ch, ids).await?;

        Ok(())
    }

    pub async fn record_reaction(&self, v: &wire::Reaction) -> Result<()> {
        let Some(emoji) = v.emoji.label() else {
            return Ok(());
        };
        let author = if let Some(member) = &v.member {
            member.user.display().to_owned()
        } else if let Some(author) = sqlx::query_scalar!(
            "select author from samebot.chat where channel=$1 and author_id=$2 and origin='live' order by seq desc limit 1",
            &v.channel_id,
            &v.user_id
        )
        .fetch_optional(&self.db)
        .await?
        {
            author
        } else if let Some(user) = optional(
            Log::ChannelLookupFailed,
            self.discord
                .get::<wire::User>(&format!("/users/{}", v.user_id))
                .await,
        ) {
            if user.bot {
                return Ok(());
            }
            user.display().to_owned()
        } else {
            return Ok(());
        };
        sqlx::query!(
            "insert into samebot.reactions(channel,message_id,emoji,user_id,author)
             select $1,$2,$3,$4,$5
             where not exists (select from samebot.chat where channel=$1 and id=$2 and origin='deleted')
             on conflict(channel,message_id,emoji,user_id) do update set author=excluded.author",
            &v.channel_id,
            &v.message_id,
            &emoji,
            &v.user_id,
            &author
        )
        .execute(&self.db)
        .await?;
        Ok(())
    }

    pub async fn remove_reaction(&self, v: &wire::Reaction) -> Result<()> {
        let Some(emoji) = v.emoji.label() else {
            return Ok(());
        };
        sqlx::query!(
            "delete from samebot.reactions where channel=$1 and message_id=$2 and emoji=$3 and user_id=$4",
            &v.channel_id,
            &v.message_id,
            &emoji,
            &v.user_id
        )
        .execute(&self.db)
        .await?;
        Ok(())
    }

    pub async fn remove_reaction_emoji(&self, v: &wire::ReactionRemoveEmoji) -> Result<()> {
        let Some(emoji) = v.emoji.label() else {
            return Ok(());
        };
        sqlx::query!(
            "delete from samebot.reactions where channel=$1 and message_id=$2 and emoji=$3",
            &v.channel_id,
            &v.message_id,
            &emoji
        )
        .execute(&self.db)
        .await?;
        Ok(())
    }

    pub async fn remove_all_reactions(&self, v: &wire::ReactionRemoveAll) -> Result<()> {
        sqlx::query!(
            "delete from samebot.reactions where channel=$1 and message_id=$2",
            &v.channel_id,
            &v.message_id
        )
        .execute(&self.db)
        .await?;
        Ok(())
    }

    pub(crate) async fn forget_previews(
        db: &mut sqlx::PgConnection,
        ch: &str,
        ids: &[String],
    ) -> Result<()> {
        sqlx::query!(
            "update samebot.chat set reply='' where channel=$1 and reply_id=any($2) and reply<>''",
            ch,
            ids
        )
        .execute(db)
        .await?;
        Ok(())
    }

    pub(crate) async fn refresh_message(&self, ch: &str, id: &str) -> Result<()> {
        ensure!(tools::snowflake(id), "invalid edited message id");
        // An edit can arrive while a stale page of unseen messages is in flight.
        // Even outside synchronized channels a live message may quote a
        // parent older than the recent window. Clear the quote without
        // importing that parent into chat.
        let known = sqlx::query_scalar!(
            "select origin from samebot.chat where channel=$1 and id=$2",
            ch,
            id
        )
        .fetch_optional(&self.db)
        .await?;
        if known.as_deref() == Some("deleted") {
            return Ok(());
        }
        if known.is_none() && !self.archived(ch) {
            return Self::forget_previews(&mut *self.db.acquire().await?, ch, &[id.to_owned()])
                .await;
        }
        let Some(v) = self.discord.message(ch, id).await? else {
            return self.erase_messages(ch, &[id.to_owned()]).await;
        };
        if !retain(&v, &self.discord.id) {
            return Ok(());
        }
        let row = self.message_row(&v).await;
        let mut tx = self.db.begin().await?;
        Self::save_messages(&mut tx, ch, &[row], false).await?;
        Self::forget_previews(&mut tx, ch, &[id.to_owned()]).await?;
        tx.commit().await?;
        Ok(())
    }
    pub async fn record_message(&self, ch: &str, v: &Message) -> Result<String> {
        let m = self.message_row(v).await;
        self.write_messages(ch, std::slice::from_ref(&m)).await?;
        Ok(line(m.id, m.author, &m.body, 0., &m.reply, &m.images, &[]))
    }

    pub async fn channel_info(&self, ch: &str) -> Channel {
        if let Some(name) = self.channels.lock().unwrap().get(ch) {
            return name.clone();
        }
        let mut cache = true;
        let mut metadata = |result| {
            optional(Log::ChannelLookupFailed, result).unwrap_or_else(|| {
                cache = false;
                ChannelInfo::default()
            })
        };
        let channel = metadata(
            self.discord
                .get::<ChannelInfo>(&format!("/channels/{ch}"))
                .await,
        );
        let name = channel.name.as_deref().unwrap_or(ch);
        let mut seed = String::new();
        let mut parent_id = None;
        let label = if let Some(parent) = channel
            .parent_id
            .as_deref()
            .filter(|_| matches!(channel.kind, 10..=12))
        {
            let p = metadata(
                self.discord
                    .get::<ChannelInfo>(&format!("/channels/{parent}"))
                    .await,
            );
            let parent_name = p.name.as_deref().unwrap_or(parent);
            // A thread inherits visibility from its parent. Keep this seed out
            // of stored chat and never use a message-supplied parent id.
            if channel.guild_id == self.guild
                && p.guild_id == self.guild
                && let Ok(thread) = ch.parse::<u64>()
            {
                let history = self
                    .discord
                    .api(
                        Method::GET,
                        &format!(
                            "/channels/{parent}/messages?limit=15&before={}",
                            thread.saturating_add(1)
                        ),
                        Value::Null,
                    )
                    .await
                    .and_then(history_messages);
                let messages = match optional(Log::ThreadHistoryFailed, history) {
                    Some(messages) => {
                        parent_id = Some(parent.to_owned());
                        messages
                    }
                    None => {
                        cache = false;
                        vec![]
                    }
                };
                let lines = messages
                    .iter()
                    .rev()
                    .filter(|m| regular(m) && (!m.author.bot || m.author.id == self.discord.id))
                    .map(|m| {
                        let who = if m.author.id == self.discord.id {
                            "samebot"
                        } else {
                            m.author.display()
                        };
                        let age = m
                            .timestamp
                            .as_deref()
                            .unwrap_or_default()
                            .parse::<chrono::DateTime<chrono::Utc>>()
                            .map_or(0., |then| (chrono::Utc::now() - then).num_seconds() as f64);
                        line(
                            &m.id,
                            who,
                            &enriched(m),
                            age,
                            &reply_to(m, &self.discord.id),
                            &[],
                            &[],
                        )
                    })
                    .collect::<Vec<_>>();
                if !lines.is_empty() {
                    seed = format!(
                        "(this thread branched off #{parent_name}. what was said there just before it)\n{}",
                        lines.join("\n")
                    );
                }
            }
            format!("thread \"{name}\" in #{parent_name}")
        } else if channel.kind == 1 {
            format!(
                "dm with {}",
                channel.recipients.first().map_or(ch, wire::User::display)
            )
        } else {
            format!("#{name}")
        };
        if channel.guild_id == self.guild
            && let Some(names) = optional(Log::EmojiLookupFailed, self.emoji_names().await)
            && !names.is_empty()
        {
            seed = format!("(custom emoji here: {})\n\n{seed}", names.join(", "));
        }
        let info = Channel {
            guild_id: channel.guild_id,
            label,
            seed,
            parent: parent_id,
        };
        if cache {
            self.channels
                .lock()
                .unwrap()
                .insert(ch.into(), info.clone());
        }
        info
    }
    pub async fn backfill(&self, ch: &str, before: &str) -> Result<Vec<String>> {
        let query = if before.is_empty() {
            "limit=50".into()
        } else {
            format!("limit=50&before={before}")
        };
        let recent = self
            .discord
            .api(
                Method::GET,
                &format!("/channels/{ch}/messages?{query}"),
                Value::Null,
            )
            .await?;
        let mut recent = history_messages(recent)?;
        let mut rows = Vec::new();
        for m in recent.iter_mut().rev() {
            if !retain(m, &self.discord.id) {
                continue;
            }
            self.fill_reply(ch, m).await;
            rows.push(self.message_row(m).await);
        }
        if !rows.is_empty()
            && let Err(error) = self.write_messages(ch, &rows).await
        {
            if rows.len() == 1 || error.as_database_error().is_none() {
                return Err(error.into());
            }
            // A malformed row rolls back the whole batch. Keep the original
            // oldest-first behavior, saving the good prefix before failing.
            for row in &rows {
                self.write_messages(ch, std::slice::from_ref(row)).await?;
            }
        }
        Ok(rows.into_iter().map(|r| r.id.to_owned()).collect())
    }
}
#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    #[test]
    fn labels_messages_and_lists_images() {
        assert_eq!(
            line(
                "1",
                "alice",
                "look at this",
                120.,
                "",
                &["https://cdn/x.png".into()],
                &[],
            ),
            "[msg 1] [2m ago] alice: look at this\n  (image: https://cdn/x.png)"
        );
        assert_eq!(
            line(
                "2",
                "samebot",
                "nice",
                60.,
                "",
                &[],
                &[
                    ReactionEntry {
                        emoji: "👍".into(),
                        author: "alice".into(),
                    },
                    ReactionEntry {
                        emoji: "👎".into(),
                        author: "carol".into(),
                    },
                    ReactionEntry {
                        emoji: "👍".into(),
                        author: "bob".into(),
                    },
                ],
            ),
            "[msg 2] [1m ago] samebot (you): nice\n  (reactions: 👍 alice, bob; 👎 carol)"
        );
        assert_eq!(age(2.), "just now");
    }
    pub(crate) fn fixture(mut v: Value) -> Message {
        v["id"] = json!("1");
        v["channel_id"] = json!("2");
        v["author"] = json!({"id":"3","username":"alice"});
        if v.get("content").is_none() {
            v["content"] = json!("");
        }
        serde_json::from_value(v).unwrap()
    }
    #[test]
    fn reply_snippets() {
        let v = json!({"message_reference":{"message_id":"4"},"referenced_message":{"id":"4","channel_id":"2","author":{"id":"bot","username":"bot"},"content":"the moon is   made of\ncheese ".repeat(10)}});
        assert_eq!(
            reply_to(&fixture(v), "bot"),
            "[msg 4] samebot (you): \"the moon is made of cheese the moon is made of cheese the moon is made of cheese…\""
        );
        assert_eq!(
            reply_to(
                &fixture(json!({"message_reference":{"message_id":"3"}})),
                "bot"
            ),
            "[msg 3] by someone"
        );
    }
}
