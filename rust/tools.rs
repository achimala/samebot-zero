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
        json!({
            "type":"function","name":"generate_media","strict":true,
            "description":"Generate an image or short GIF with the image model and post it to the channel. Recent chat images, and reference photos of people in the group named in the prompt, are used automatically. To change an image that's already in the chat, pass its message id as edit_message_id and say what to change in the prompt. For charts or diagrams, make them with code in your sandbox instead.",
            "parameters":{"type":"object","additionalProperties":false,"required":["kind","prompt","aspect_ratio","edit_message_id"],"properties":{
                "kind":{"type":"string","enum":["img","emoji","gif","gifemoji","video"]},
                "prompt":{"type":"string","description":"One focused scene: subject, style, setting. Name people by their chat name."},
                "aspect_ratio":{"type":["string","null"],"enum":["1:1","2:3","3:2","3:4","4:3","9:16","16:9","21:9",null]},
                "edit_message_id":{"type":["string","null"],"description":"The [msg …] id of a message with an image to edit (or animate, with gif). The prompt then says what to change."}
            }}
        }),
        tool(
            "read_images",
            "Look at the images attached to an earlier message in this channel. Use its [msg …] id.",
            &["message_id"],
        ),
        tool(
            "react",
            "React to a chat message with an emoji (unicode, or a custom emoji name from the server).",
            &["message_id", "emoji"],
        ),
        tool(
            "remember",
            "Save or replace a short durable channel note. Use a stable name.",
            &["name", "text"],
        ),
        tool(
            "search_memory",
            "Search this channel's message history and what's been learned about people. Use it for 'remember when', 'what did x say about y', or facts about someone, and before saying you don't remember something. To read a complete note, search for its path.",
            &["query"],
        ),
        tool(
            "file_issue",
            "Publish a public GitHub issue on explicit request. Include only the requested bug or suggestion. Omit private chat and identifying details.",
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
        crate::logs::tool(),
        crate::automation::tool(),
    ];
    if home {
        tools.push(crate::scrapbook::tool());
    }
    Value::Array(tools)
}
impl Bot {
    async fn emojis(&self) -> Result<Vec<Value>> {
        let mut result = vec![];
        for guild in [&self.guild, &self.emoji_guild] {
            let list = self
                .discord
                .api(Method::GET, &format!("/guilds/{guild}/emojis"), Value::Null)
                .await?;
            result.extend(list.as_array().context("emoji list")?.iter().cloned());
            if self.guild == self.emoji_guild {
                break;
            }
        }
        Ok(result)
    }
    pub async fn emoji_names(&self) -> Result<Vec<String>> {
        Ok(self
            .emojis()
            .await?
            .iter()
            .map(|e| s(e, "name").to_string())
            .collect())
    }
    pub async fn react(&self, ch: &str, id: &str, emoji: &str) -> Result<Value> {
        ensure!(snowflake(id), "invalid message id");
        let raw = emoji.trim().trim_matches(':');
        ensure!(!raw.is_empty() && raw.len() < 128, "invalid emoji");
        let name = raw
            .strip_prefix("<:")
            .or_else(|| raw.strip_prefix("<a:"))
            .and_then(|t| t.split_once(':'))
            .map(|x| x.0)
            .unwrap_or(raw);
        let resolved = if name.is_ascii() {
            let list = self.emojis().await?;
            let e = list
                .iter()
                .find(|e| e["name"] == name)
                .context("unknown emoji")?;
            format!("{name}:{}", s(e, "id"))
        } else {
            raw.to_string()
        };
        let encoded =
            percent_encoding::utf8_percent_encode(&resolved, percent_encoding::NON_ALPHANUMERIC);
        self.discord
            .api(
                Method::PUT,
                &format!("/channels/{ch}/messages/{id}/reactions/{encoded}/@me"),
                Value::Null,
            )
            .await?;
        Ok(json!("reacted"))
    }
    pub async fn source_message(&self, ch: &str, id: &str) -> Result<Option<Value>> {
        ensure!(snowflake(id), "invalid message id");
        match self
            .discord
            .api(
                Method::GET,
                &format!("/channels/{ch}/messages/{id}"),
                Value::Null,
            )
            .await
        {
            Ok(message) => Ok(Some(message)),
            Err(e)
                if e.downcast_ref::<reqwest::Error>().and_then(|e| e.status())
                    == Some(reqwest::StatusCode::NOT_FOUND) =>
            {
                Ok(None)
            }
            Err(e) => Err(e),
        }
    }
    async fn chat_media(&self, ch: &str, id: &str, v: &Value, args: &Value) -> Result<Value> {
        let kind = s(args, "kind");
        ensure!(
            matches!(kind, "img" | "emoji" | "video" | "gif" | "gifemoji"),
            "invalid media kind"
        );
        let emoji = kind.ends_with("emoji");
        ensure!(
            !emoji || v["guild_id"] == self.guild,
            "server emoji unavailable in DMs"
        );
        let target = s(args, "edit_message_id");
        let source = if target.is_empty() {
            Value::Null
        } else {
            let Some(source) = self.source_message(ch, target).await? else {
                return Ok(json!(format!(
                    "couldn't find an image on message {target} (Discord 404)"
                )));
            };
            source
        };
        let url = image_url(&source).unwrap_or_default();
        if !target.is_empty() && url.is_empty() {
            return Ok(json!(format!("couldn't find an image on message {target}")));
        }
        let mut data = self.image_request(kind, s(args, "prompt"), &source);
        data["aspect_ratio"] = args["aspect_ratio"].clone();
        if !url.is_empty() {
            data["edit"] = true.into();
        } else {
            let images: Vec<sqlx::types::Json<Vec<Value>>> = sqlx::query_scalar(
                "select images from (
                 select seq,created,images from samebot.chat where channel=$1 order by created desc,seq desc limit 50
               ) recent where images<>'[]'::jsonb order by created desc,seq desc limit 4",
            )
            .bind(ch)
            .fetch_all(&self.db)
            .await?;
            data["references"] = Value::Array(images.into_iter().rev().flat_map(|v| v.0).collect());
        }
        if !emoji {
            let indicator = fastrand::choice(["⏳", "🎨", "✨"]).unwrap();
            if let Ok(msg)=self.discord.api(Method::POST,&format!("/channels/{ch}/messages"),
                json!({"content":format!("{indicator} generating..."),"nonce":chat::nonce(&format!("media-{id}")),"enforce_nonce":true})).await {
                data["placeholder"]=msg["id"].clone();
            }
        }
        match self.draw(ch, s(&v["author"], "id"), &data, url).await {
            Ok(posted) => Ok(posted),
            Err(error) => {
                let label = match kind {
                    "gif" | "gifemoji" => "GIF",
                    "video" => "video",
                    "emoji" => "emoji",
                    _ => "image",
                };
                let reason = format!("failed to generate {label}");
                log(
                    40,
                    "media generation failed",
                    json!({"kind":kind,"error":error.to_string()}),
                );
                if let Some(post) = data["placeholder"].as_str() {
                    self.discord
                        .api(
                            Method::PATCH,
                            &format!("/channels/{ch}/messages/{post}"),
                            json!({"content":reason}),
                        )
                        .await?;
                }
                Ok(json!(reason))
            }
        }
    }
    pub async fn tool(&self, ch: &str, id: &str, v: &Value, call: &Value) -> Result<Value> {
        let args: Value = serde_json::from_str(s(call, "arguments"))?;
        match s(call, "name") {
            "read_images" => {
                let Some(message) = self.source_message(ch, s(&args, "message_id")).await? else {
                    return Ok(json!("Discord message not found"));
                };
                let images = self.vision_inputs(&message).await;
                Ok(if images.is_empty() {
                    json!("no attached images")
                } else {
                    Value::Array(images)
                })
            }
            "generate_media" => self.chat_media(ch, s(call, "call_id"), v, &args).await,
            "schedule" => self.manage_schedule(ch, s(&v["author"], "id"), &args).await,
            "read_logs" => self.read_logs(&args).await,
            "start_fix" => self.start_fix(id, ch, s(&v["author"], "id"), &args).await,
            "coding_account" => self.coding_button(ch).await,
            "job_status" => self.status(ch).await,
            "research" => {
                self.enqueue(id, ch, ch, s(&args, "task"), false).await?;
                Ok(json!("queued"))
            }
            "file_issue" => self.issue(s(&args, "title"), s(&args, "description")).await,
            "react" => {
                self.react(
                    ch,
                    args["message_id"]
                        .as_str()
                        .filter(|v| !v.is_empty())
                        .unwrap_or(id),
                    s(&args, "emoji"),
                )
                .await
            }
            "remember" => {
                self.remember(ch, s(&args, "name"), s(&args, "text"), id)
                    .await?;
                Ok(json!("saved"))
            }
            "search_memory" => Ok(json!(self.recall(ch, s(&args, "query")).await?)),
            "scrapbook" if ch == self.home => self.scrapbook(ch, s(call, "call_id"), &args).await,
            _ => anyhow::bail!("tool unavailable in this channel"),
        }
    }
}

pub fn snowflake(id: &str) -> bool {
    !id.is_empty() && id.len() <= 20 && id.bytes().all(|c| c.is_ascii_digit())
}
fn image_url(message: &Value) -> Option<&str> {
    discord::image_attachment(message)?["url"].as_str()
}
