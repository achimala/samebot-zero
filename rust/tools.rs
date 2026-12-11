use super::*;
use reqwest::Method;
fn tool(name: &str, description: &str, fields: &[&str]) -> Value {
    let properties: serde_json::Map<String, Value> = fields
        .iter()
        .map(|k| (k.to_string(), json!({"type":"string"})))
        .collect();
    json!({"type":"function","name":name,"description":description,"parameters":{"type":"object","properties":properties,"required":fields,"additionalProperties":false},"strict":true})
}
pub fn definitions() -> Value {
    json!([{"type":"web_search"},
 tool("react","React to the latest message with one Unicode emoji",&["emoji"]),
 tool("remember","Save or replace a short durable channel note. Use a stable name.",&["name","text"]),
 tool("search_memory","Find prior quotes or notes from this channel",&["query"]),
 tool("file_issue","Record a bug or suggestion on GitHub on explicit request. Omit private details.",&["title","description"]),
 tool("research","Start a longer research or analysis job. Returns immediately.",&["task"]),
 tool("job_status","Inspect jobs in this conversation",&[]),
 tool("scrapbook","Find a saved group quote by keywords, empty for random",&["query"])])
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
    pub async fn tool(&self, ch: &str, id: &str, call: &Value) -> Result<Value> {
        let args: Value = serde_json::from_str(s(call, "arguments"))?;
        match s(call, "name") {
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
