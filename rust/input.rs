//! Discord history as seen by the chat model. Keep display text out of identity checks.
use super::*;
use reqwest::Method;

#[derive(Clone)]
pub struct Channel {
    pub label: String,
    pub guild_id: String,
    pub seed: String,
    pub parent: Option<String>,
}

#[derive(serde::Serialize)]
struct MessageRow<'a> {
    id: &'a str,
    author: &'a str,
    body: String,
    created: Option<&'a str>,
    images: Value,
    reply: String,
}

pub fn regular(v: &Value) -> bool {
    matches!(v["type"].as_u64().unwrap_or(0), 0 | 19 | 20 | 23)
}
pub(crate) fn display(user: &Value) -> &str {
    user["global_name"]
        .as_str()
        .unwrap_or_else(|| s(user, "username"))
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
fn line(id: &str, who: &str, body: &str, seconds: f64, reply: &str, images: &Value) -> String {
    let author = if who == "samebot" {
        "samebot (you)"
    } else {
        who
    };
    let mut text = format!("[msg {id}] [{}] {author}: {body}", age(seconds));
    if !reply.is_empty() {
        text.push_str(&format!("\n  (replying to {reply})"))
    }
    for url in images
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        text.push_str(&format!("\n  (image: {url})"));
    }
    text
}
fn reply_to(v: &Value, bot: &str) -> String {
    let reference = &v["message_reference"];
    let id = s(reference, "message_id");
    if id.is_empty()
        || reference["channel_id"]
            .as_str()
            .is_some_and(|ch| ch != v["channel_id"])
    {
        return String::new();
    }
    let m = &v["referenced_message"];
    let author = if m["author"]["id"] == bot {
        "samebot (you)"
    } else {
        display(&m["author"])
    };
    let body = s(m, "content")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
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
    pub images: Value,
    pub reply: String,
    pub seconds: f64,
    pub day: String,
}
pub fn history_line(r: &HistoryRow) -> String {
    line(&r.id, &r.author, &r.body, r.seconds, &r.reply, &r.images)
}
fn enriched(v: &Value) -> String {
    let mut text = s(v, "content").trim().to_string();
    for u in v["mentions"].as_array().into_iter().flatten() {
        let id = s(u, "id");
        let name = format!(
            "@{}",
            u["member"]["nick"].as_str().unwrap_or_else(|| display(u))
        );
        text = text
            .replace(&format!("<@{id}>"), &name)
            .replace(&format!("<@!{id}>"), &name);
    }
    for c in v["mention_channels"].as_array().into_iter().flatten() {
        text = text.replace(&format!("<#{}>", s(c, "id")), &format!("#{}", s(c, "name")));
    }
    if text.is_empty() {
        "(silent)".into()
    } else {
        text
    }
}
impl Bot {
    pub async fn fill_reply(&self, ch: &str, v: &mut Value) {
        if v["message_reference"]["channel_id"]
            .as_str()
            .is_some_and(|id| id != ch)
        {
            v["referenced_message"] = Value::Null;
            return;
        }
        let target = &v["message_reference"];
        if v["referenced_message"].is_null()
            && target["message_id"]
                .as_str()
                .is_some_and(crate::tools::snowflake)
            && target["channel_id"].as_str().is_none_or(|id| id == ch)
            && let Ok(m) = self
                .discord
                .api(
                    Method::GET,
                    &format!("/channels/{ch}/messages/{}", s(target, "message_id")),
                    Value::Null,
                )
                .await
            && !m.to_string().contains("sk-ant-")
        {
            v["referenced_message"] = m;
        }
    }
    async fn message_row<'a>(&self, v: &'a Value) -> MessageRow<'a> {
        let id = s(v, "id");
        let who = if v["author"]["id"] == self.discord.id {
            "samebot"
        } else {
            display(&v["author"])
        };
        let mut text = enriched(v);
        let guild = s(v, "guild_id");
        if guild == self.guild
            && text.contains("<#")
            && let Ok(list) = self
                .discord
                .api(
                    Method::GET,
                    &format!("/guilds/{guild}/channels"),
                    Value::Null,
                )
                .await
        {
            for c in list.as_array().into_iter().flatten() {
                text = text.replace(&format!("<#{}>", s(c, "id")), &format!("#{}", s(c, "name")));
            }
        }
        if guild == self.guild
            && text.contains("<@&")
            && let Ok(g) = self
                .discord
                .api(Method::GET, &format!("/guilds/{guild}"), Value::Null)
                .await
        {
            for role in g["roles"].as_array().into_iter().flatten() {
                text = text.replace(
                    &format!("<@&{}>", s(role, "id")),
                    &format!("@{}", s(role, "name").trim_start_matches('@')),
                );
            }
        }
        let reply = reply_to(v, &self.discord.id);
        let images = json!(
            v["attachments"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|a| s(a, "content_type").starts_with("image/"))
                .filter_map(|a| a["url"].as_str())
                .collect::<Vec<_>>()
        );
        MessageRow {
            id,
            author: who,
            body: text,
            created: v["timestamp"].as_str(),
            images,
            reply,
        }
    }
    async fn write_messages(&self, ch: &str, rows: &[MessageRow<'_>]) -> sqlx::Result<()> {
        sqlx::query!("insert into samebot.chat(id,channel,author,body,created,images,reply)
            select m->>'id',$1,m->>'author',m->>'body',coalesce((m->>'created')::timestamptz,now()),m->'images',m->>'reply'
            from jsonb_array_elements($2) with ordinality as page(m,position) order by position
            on conflict (id) do update set images=excluded.images,reply=excluded.reply
            where samebot.chat.channel=excluded.channel and (samebot.chat.images,samebot.chat.reply) is distinct from (excluded.images,excluded.reply)",ch,serde_json::to_value(rows).expect("serializable messages")).execute(&self.db).await?;
        Ok(())
    }
    pub async fn record_message(&self, ch: &str, v: &Value) -> Result<String> {
        let m = self.message_row(v).await;
        self.write_messages(ch, std::slice::from_ref(&m)).await?;
        Ok(line(m.id, m.author, &m.body, 0., &m.reply, &m.images))
    }

    pub async fn channel_info(&self, ch: &str) -> Channel {
        if let Some(name) = self.channels.lock().unwrap().get(ch) {
            return name.clone();
        }
        let channel = self
            .discord
            .api(Method::GET, &format!("/channels/{ch}"), Value::Null)
            .await
            .unwrap_or_default();
        let name = channel["name"].as_str().unwrap_or(ch);
        let mut seed = String::new();
        let mut parent_id = None;
        let label = if let Some(parent) = channel["parent_id"]
            .as_str()
            .filter(|_| matches!(channel["type"].as_u64(), Some(10..=12)))
        {
            let p = self
                .discord
                .api(Method::GET, &format!("/channels/{parent}"), Value::Null)
                .await
                .unwrap_or_default();
            let parent_name = p["name"].as_str().unwrap_or(parent);
            // A thread inherits visibility from its parent. Keep this seed out
            // of stored chat and never use a message-supplied parent id.
            if channel["guild_id"] == self.guild
                && p["guild_id"] == self.guild
                && let Ok(thread) = ch.parse::<u64>()
                && let Ok(history) = self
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
            {
                parent_id = Some(parent.to_owned());
                let lines = history
                    .as_array()
                    .into_iter()
                    .flatten()
                    .rev()
                    .filter(|m| {
                        regular(m)
                            && !m.to_string().contains("sk-ant-")
                            && (m["author"]["bot"] != true || m["author"]["id"] == self.discord.id)
                    })
                    .map(|m| {
                        let who = if m["author"]["id"] == self.discord.id {
                            "samebot"
                        } else {
                            display(&m["author"])
                        };
                        let age = s(m, "timestamp")
                            .parse::<chrono::DateTime<chrono::Utc>>()
                            .map_or(0., |then| (chrono::Utc::now() - then).num_seconds() as f64);
                        line(
                            s(m, "id"),
                            who,
                            &enriched(m),
                            age,
                            &reply_to(m, &self.discord.id),
                            &Value::Null,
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
        } else if channel["type"] == 1 {
            format!("dm with {}", display(&channel["recipients"][0]))
        } else {
            format!("#{name}")
        };
        if channel["guild_id"] == self.guild
            && let Ok(names) = self.emoji_names().await
            && !names.is_empty()
        {
            seed = format!("(custom emoji here: {})\n\n{seed}", names.join(", "));
        }
        let info = Channel {
            guild_id: s(&channel, "guild_id").into(),
            label,
            seed,
            parent: parent_id,
        };
        self.channels
            .lock()
            .unwrap()
            .insert(ch.into(), info.clone());
        info
    }
    pub async fn backfill(&self, ch: &str, before: &str) -> Result<Vec<String>> {
        let query = if before.is_empty() {
            "limit=50".into()
        } else {
            format!("limit=50&before={before}")
        };
        let mut recent = self
            .discord
            .api(
                Method::GET,
                &format!("/channels/{ch}/messages?{query}"),
                Value::Null,
            )
            .await?;
        let mut rows = Vec::new();
        for m in recent.as_array_mut().into_iter().flatten().rev() {
            if !regular(m)
                || m.to_string().contains("sk-ant-")
                || m["author"]["bot"] == true
                    && (m["author"]["id"] != self.discord.id
                        || s(m, "content").starts_with("**:")
                        || (s(m, "content").is_empty() && discord::image_attachment(m).is_none()))
            {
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
mod tests {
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
                &json!(["https://cdn/x.png"])
            ),
            "[msg 1] [2m ago] alice: look at this\n  (image: https://cdn/x.png)"
        );
        assert_eq!(
            line("2", "samebot", "nice", 60., "", &json!([])),
            "[msg 2] [1m ago] samebot (you): nice"
        );
        assert_eq!(age(2.), "just now");
    }
    #[test]
    fn reply_snippets() {
        let v = json!({"message_reference":{"message_id":"4"},"referenced_message":{"author":{"id":"bot"},"content":"the moon is   made of\ncheese ".repeat(10)}});
        assert_eq!(
            reply_to(&v, "bot"),
            "[msg 4] samebot (you): \"the moon is made of cheese the moon is made of cheese the moon is made of cheese…\""
        );
        assert_eq!(
            reply_to(&json!({"message_reference":{"message_id":"3"}}), "bot"),
            "[msg 3] by someone"
        );
    }
}
