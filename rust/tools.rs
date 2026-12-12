use super::*;
use reqwest::Method;
fn tool(name: &str, description: &str, fields: &[&str]) -> Value {
    let properties: serde_json::Map<String, Value> = fields
        .iter()
        .map(|k| (k.to_string(), json!({"type":"string"})))
        .collect();
    json!({"type":"function","name":name,"description":description,"parameters":{"type":"object","properties":properties,"required":fields,"additionalProperties":false},"strict":true})
}
pub fn definitions(home: bool) -> Value {
    let mut tools = vec![
        json!({"type":"web_search"}),
        tool(
            "generate_media",
            "Post img, emoji, gif, gifemoji or video. Use the current or replied image for edits.",
            &["kind", "prompt"],
        ),
        tool(
            "react",
            "React to the latest message with one Unicode emoji",
            &["emoji"],
        ),
        tool(
            "remember",
            "Save or replace a short durable channel note. Use a stable name.",
            &["name", "text"],
        ),
        tool(
            "search_memory",
            "Find prior quotes or notes from this channel",
            &["query"],
        ),
        tool(
            "file_issue",
            "Record a bug or suggestion on GitHub on explicit request. Omit private details.",
            &["title", "description"],
        ),
        json!({
            "type":"function","name":"start_fix","strict":true,
            "description":"Start a coding job to implement an explicitly requested change to samebot. Inside a review thread this revises the existing PR. Put the feedback in task and set issue to null. The runtime checks the current Discord sender. Use an issue number from context when available.",
            "parameters":{"type":"object","additionalProperties":false,"required":["issue","task"],
                "properties":{
                    "issue":{"type":["integer","null"],"description":"GitHub issue number, or null for a standalone change."},
                    "task":{"type":"string","description":"Requested change or additional directions for the issue. Omit private details."}
                }}
        }),
        tool(
            "research",
            "Start a longer research or analysis job. Returns immediately.",
            &["task"],
        ),
        tool(
            "coding_account",
            "Post a button for the speaker to privately connect, manage or disconnect their coding account. Never request credentials in chat.",
            &[],
        ),
        tool("job_status", "Inspect jobs in this conversation", &[]),
        tool(
            "scrapbook",
            "Find a saved group quote by keywords, empty for random",
            &["query"],
        ),
    ];
    if !home {
        tools.retain(|t| t["name"] != "file_issue" && t["name"] != "scrapbook");
    }
    Value::Array(tools)
}
impl Bot {
    pub async fn react(&self, ch: &str, id: &str, emoji: &str) -> Result<Value> {
        ensure!(
            !emoji.is_empty()
                && emoji.chars().count() < 40
                && !emoji.contains(['/', '?', '#', '%', '.']),
            "invalid emoji"
        );
        self.discord
            .api(
                Method::PUT,
                &format!("/channels/{ch}/messages/{id}/reactions/{emoji}/@me"),
                Value::Null,
            )
            .await?;
        Ok(json!("done"))
    }
    pub async fn tool(&self, ch: &str, id: &str, v: &Value, call: &Value) -> Result<Value> {
        let args: Value = serde_json::from_str(s(call, "arguments"))?;
        match s(call, "name") {
            "generate_media" => {
                let kind = s(&args, "kind");
                ensure!(
                    matches!(kind, "img" | "emoji" | "video" | "gif" | "gifemoji"),
                    "invalid media kind"
                );
                ensure!(
                    !kind.ends_with("emoji") || v["guild_id"] == self.guild,
                    "server emoji unavailable in DMs"
                );
                let source = if s(&v["attachments"][0], "url").is_empty() {
                    &v["referenced_message"]
                } else {
                    v
                };
                let data = self.image_request(kind, s(&args, "prompt"), source);
                self.draw(
                    ch,
                    s(&v["author"], "id"),
                    &data,
                    s(&source["attachments"][0], "url"),
                )
                .await
            }
            "start_fix" => self.start_fix(id, ch, s(&v["author"], "id"), &args).await,
            "coding_account" => self.coding_button(ch).await,
            "job_status" => self.status(ch).await,
            "research" => {
                self.enqueue(id, ch, ch, s(&args, "task"), false).await?;
                Ok(json!("queued"))
            }
            "file_issue" if ch == self.home => {
                self.issue(s(&args, "title"), s(&args, "description")).await
            }
            "react" => self.react(ch, id, s(&args, "emoji")).await,
            "remember" => {
                self.remember(ch, s(&args, "name"), s(&args, "text"), id)
                    .await?;
                Ok(json!("saved"))
            }
            "search_memory" => Ok(json!(self.recall(ch, s(&args, "query")).await?)),
            "scrapbook" if ch == self.home => {
                let entries:Vec<String>=sqlx::query_scalar("select author||': '||key_message from public.scrapbook_memories where key_message ilike '%'||$1||'%' order by random() limit 4").bind(s(&args,"query")).fetch_all(&self.db).await?;
                Ok(json!(entries))
            }
            _ => anyhow::bail!("tool unavailable in this channel"),
        }
    }
}
