use super::*;
use contract::{Caller, Media, MediaKind, Tool};
use reqwest::Method;
impl Bot {
    async fn emojis(&self) -> Result<Vec<wire::Emoji>> {
        let mut result = vec![];
        for guild in [&self.guild, &self.emoji_guild] {
            result.extend(
                self.discord
                    .get::<Vec<wire::Emoji>>(&format!("/guilds/{guild}/emojis"))
                    .await?,
            );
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
            .map(|e| e.name.clone())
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
                .find(|e| e.name == name)
                .context("unknown emoji")?;
            format!("{name}:{}", e.id)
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
    pub async fn source_message(&self, ch: &str, id: &str) -> Result<Option<wire::Message>> {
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
            Ok(message) => Ok(Some(serde_json::from_value(message)?)),
            Err(e)
                if e.downcast_ref::<reqwest::Error>().and_then(|e| e.status())
                    == Some(reqwest::StatusCode::NOT_FOUND) =>
            {
                Ok(None)
            }
            Err(e) => Err(e),
        }
    }
    async fn chat_media(&self, caller: Caller<'_>, id: &str, args: &Media) -> Result<Value> {
        let ch = caller.channel.0;
        let kind = args.kind;
        let emoji = kind.emoji();
        ensure!(
            !emoji || caller.guild == self.guild,
            "server emoji unavailable in DMs"
        );
        let target = args.edit_message_id.as_ref().map_or("", |id| id.0.as_str());
        let source = if target.is_empty() {
            None
        } else {
            let Some(source) = self.source_message(ch, target).await? else {
                return Ok(json!(format!(
                    "couldn't find an image on message {target} (Discord 404)"
                )));
            };
            Some(source)
        };
        let url = source
            .as_ref()
            .and_then(discord::image_attachment)
            .map(|f| f.url.as_str())
            .unwrap_or_default();
        if !target.is_empty() && url.is_empty() {
            return Ok(json!(format!("couldn't find an image on message {target}")));
        }
        let mut data = self.image_request(kind, &args.prompt, source.as_ref());
        data.aspect_ratio = args.aspect_ratio;
        if !url.is_empty() {
            data.edit = true;
        } else {
            let images = sqlx::query_scalar!(r#"select images as "images!: sqlx::types::Json<Vec<String>>" from (
                 select seq,created,images from samebot.chat where channel=$1 and origin='live' order by created desc,seq desc limit 50
               ) recent where images<>'[]'::jsonb order by created desc,seq desc limit 4"#,ch)
            .fetch_all(&self.db)
            .await?;
            data.references = images.into_iter().rev().flat_map(|v| v.0).collect();
        }
        if !emoji {
            let indicator = fastrand::choice(["⏳", "🎨", "✨"]).unwrap();
            if let Some(msg)=optional(Log::MediaPlaceholderFailed,self.discord.api(Method::POST,&format!("/channels/{ch}/messages"),
                json!({"content":format!("{indicator} generating..."),"nonce":chat::nonce(&format!("media-{id}")),"enforce_nonce":true})).await) {
                data.placeholder=Some(wire::Id::deserialize(msg)?.id);
            }
        }
        match self.draw(ch, &data, url).await {
            Ok(posted) => Ok(posted),
            Err(error) => {
                let label = match kind {
                    MediaKind::Gif | MediaKind::GifEmoji => "GIF",
                    MediaKind::Video => "video",
                    MediaKind::Emoji => "emoji",
                    MediaKind::Img => "image",
                };
                let failure = format!("failed to generate {label}");
                log(
                    Log::MediaGenerationFailed,
                    json!({"kind":kind,"error":reason(&error)}),
                );
                if let Some(post) = data.placeholder.as_deref() {
                    self.discord
                        .api(
                            Method::PATCH,
                            &format!("/channels/{ch}/messages/{post}"),
                            json!({"content":failure}),
                        )
                        .await?;
                }
                Ok(json!(failure))
            }
        }
    }
    pub async fn tool(
        &self,
        caller: Caller<'_>,
        id: &str,
        call_id: &str,
        tool: &Tool,
    ) -> Result<Value> {
        let ch = caller.channel.0;
        match tool {
            Tool::ReadImages { message_id } => {
                let Some(message) = self.source_message(ch, &message_id.0).await? else {
                    return Ok(json!("Discord message not found"));
                };
                let images = self.vision_inputs(&message).await;
                Ok(if images.is_empty() {
                    json!("no attached images")
                } else {
                    Value::Array(images)
                })
            }
            Tool::GenerateMedia(args) => self.chat_media(caller, call_id, args).await,
            Tool::Schedule { request } => {
                self.manage_schedule(caller.channel, caller.user, request)
                    .await
            }
            Tool::ReadLogs(args) => self.read_logs(args).await,
            Tool::StartFix(args) => self.start_fix(id, caller.channel, caller.user, args).await,
            Tool::CodingAccount {} => self.coding_button(ch).await,
            Tool::JobStatus {} => self.status(ch).await,
            Tool::BackgroundTask { task, environment } => {
                self.enqueue(id, jobs::Task::Background(caller, *environment), task)
                    .await?;
                Ok(json!("queued"))
            }
            Tool::FileIssue { title, description } => self.issue(title, description).await,
            Tool::React { message_id, emoji } => {
                self.react(
                    ch,
                    if message_id.0.is_empty() {
                        if self.origin == Origin::Scheduled {
                            return Ok(json!(
                                "A wake has no trigger message. Supply a message ID."
                            ));
                        }
                        id
                    } else {
                        &message_id.0
                    },
                    emoji,
                )
                .await
            }
            Tool::Remember { name, text } => {
                self.remember(ch, name, text, id).await?;
                Ok(json!("saved"))
            }
            Tool::History(filters) => self.read_history(caller, filters).await,
            Tool::SearchHistory(args) => Ok(self
                .discord_history(caller, history::Request::search(args))
                .await),
            Tool::HistoryContext { message_id } => Ok(self
                .discord_history(caller, history::Request::context(&message_id.0))
                .await),
            Tool::SearchMemory { query } => Ok(json!(self.recall(ch, query).await?)),
            Tool::Scrapbook { action, query } => {
                self.scrapbook(ch, call_id, action, query.as_deref()).await
            }
            Tool::StaySilent {} => anyhow::bail!("silence is a turn outcome"),
        }
    }
}

pub fn snowflake(id: &str) -> bool {
    !id.is_empty() && id.len() <= 20 && id.bytes().all(|c| c.is_ascii_digit())
}
