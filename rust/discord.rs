use super::*;
use reqwest::Method;
use wire::{CommandName, Interaction, Message};
#[derive(Deserialize, serde::Serialize)]
struct Registration {
    name: CommandName,
    #[serde(flatten)]
    fields: serde_json::Map<String, Value>,
}
#[derive(Clone)]
pub struct Discord {
    http: reqwest::Client,
    base: String,
    token: String,
    pub id: String,
}
pub struct File {
    pub name: String,
    pub bytes: Vec<u8>,
}
impl Discord {
    pub fn new(http: reqwest::Client, test: bool) -> Result<Self> {
        Ok(Self {
            http,
            base: if test {
                format!("{}/api/v10", required("FAKECORD_URL")?)
            } else {
                "https://discord.com/api/v10".into()
            },
            token: required("DISCORD_TOKEN")?,
            id: required("DISCORD_APP_ID")?,
        })
    }
    pub async fn get<T: serde::de::DeserializeOwned>(&self, path: &str) -> Result<T> {
        Ok(serde_json::from_value(
            self.api(Method::GET, path, Value::Null).await?,
        )?)
    }
    pub async fn api(&self, method: Method, path: &str, data: Value) -> Result<Value> {
        let mut req = self.request(method, path);
        if !data.is_null() {
            req = req.json(&data);
        }
        let response = Self::send(req, false)
            .await?
            .error_for_status()
            .map_err(reqwest::Error::without_url)?;
        let status = response.status();
        if status == reqwest::StatusCode::NO_CONTENT {
            return Ok(Value::Null);
        }
        ensure!(status.is_success(), "unexpected Discord status {status}");
        Ok(response.json().await.map_err(reqwest::Error::without_url)?)
    }

    fn request(&self, method: Method, path: &str) -> reqwest::RequestBuilder {
        self.http
            .request(method, format!("{}{path}", self.base))
            .header("Authorization", format!("Bot {}", self.token))
    }

    pub async fn message(&self, channel: &str, id: &str) -> Result<Option<wire::Message>> {
        ensure!(tools::snowflake(id), "invalid message id");
        let request = self.request(Method::GET, &format!("/channels/{channel}/messages/{id}"));
        let response = Self::send(request, false).await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            #[derive(Deserialize)]
            struct Missing {
                code: u32,
            }
            ensure!(
                response
                    .json::<Missing>()
                    .await
                    .map_err(reqwest::Error::without_url)?
                    .code
                    == 10008,
                "channel unavailable"
            );
            return Ok(None);
        }
        let raw = response
            .error_for_status()
            .map_err(reqwest::Error::without_url)?
            .json::<Value>()
            .await
            .map_err(reqwest::Error::without_url)?;
        if raw.to_string().contains("sk-ant-") {
            return Ok(None);
        }
        let m = wire::Message::deserialize(raw)?;
        ensure!(
            m.id == id && m.channel_id == channel,
            "wrong Discord message"
        );
        Ok(Some(m))
    }
    pub async fn search_messages(
        &self,
        guild: &str,
        query: &impl serde::Serialize,
    ) -> Result<reqwest::Response> {
        Self::send(
            self.request(Method::GET, &format!("/guilds/{guild}/messages/search"))
                .query(query),
            true,
        )
        .await
    }

    async fn send(request: reqwest::RequestBuilder, search: bool) -> Result<reqwest::Response> {
        let mut retries = 3;
        loop {
            let req = request
                .try_clone()
                .context("unable to repeat Discord request")?;
            let response = req.send().await.map_err(|e| e.without_url())?;
            let status = response.status();
            let indexing = search && status.as_u16() == 202;
            if (status.as_u16() == 429 || indexing) && retries > 0 {
                retries -= 1;
                if search {
                    log(Log::HistoryRetry, json!({"status":status.as_u16()}));
                }
                #[derive(Deserialize)]
                struct Retry {
                    retry_after: f64,
                }
                let body: Retry = response.json().await.map_err(reqwest::Error::without_url)?;
                let delay = if indexing && body.retry_after == 0.0 {
                    1.0
                } else {
                    body.retry_after
                };
                tokio::time::sleep(Duration::try_from_secs_f64(delay)?).await;
                continue;
            }
            return Ok(response);
        }
    }
    pub async fn register(&self, guild: &str, emoji_guild: &str) -> Result<()> {
        let commands: Vec<Registration> = serde_json::from_str(include_str!("commands.json"))?;
        self.api(
            Method::PUT,
            &format!("/applications/{}/guilds/{guild}/commands", self.id),
            json!(commands),
        )
        .await?;
        if guild != emoji_guild {
            let media = commands
                .into_iter()
                .filter(|c| media_interaction(Some(c.name), ""))
                .collect::<Vec<_>>();
            if let Err(e) = self
                .api(
                    Method::PUT,
                    &format!("/applications/{}/guilds/{emoji_guild}/commands", self.id),
                    json!(media),
                )
                .await
            {
                log(
                    Log::EmojiGuildRegistrationFailed,
                    json!({"error":e.to_string()}),
                );
            }
        }
        Ok(())
    }
}
impl Discord {
    pub async fn file(&self, ch: &str, name: &str, data: Vec<u8>, caption: &str) -> Result<Value> {
        self.upload(ch, name, data, caption, "", json!([])).await
    }
    pub async fn upload(
        &self,
        ch: &str,
        name: &str,
        data: Vec<u8>,
        caption: &str,
        description: &str,
        components: Value,
    ) -> Result<Value> {
        self.send_file(
            Upload::Post(ch),
            name,
            data,
            caption,
            description,
            components,
        )
        .await
    }

    pub fn original(&self, v: &Interaction) -> String {
        format!("/webhooks/{}/{}/messages/@original", self.id, v.token)
    }

    pub async fn send_file(
        &self,
        target: Upload<'_>,
        name: &str,
        data: Vec<u8>,
        caption: &str,
        description: &str,
        components: Value,
    ) -> Result<Value> {
        let (method, path) = match target {
            Upload::Post(ch) => (Method::POST, format!("/channels/{ch}/messages")),
            Upload::Update(ch, id) => (Method::PATCH, format!("/channels/{ch}/messages/{id}")),
            Upload::Reply(v) => (Method::PATCH, self.original(v)),
        };
        let payload =
            json!({"content":caption,"components":components,"allowed_mentions":{"parse":[]}});
        self.multipart(
            method,
            path,
            payload,
            vec![File {
                name: name.to_owned(),
                bytes: data,
            }],
            description,
        )
        .await
    }

    pub async fn multipart(
        &self,
        method: Method,
        path: String,
        mut payload: Value,
        files: Vec<File>,
        description: &str,
    ) -> Result<Value> {
        let mut form = reqwest::multipart::Form::new();
        let mut attachments = Vec::new();
        for (id, File { name, bytes }) in files.into_iter().enumerate() {
            let part = reqwest::multipart::Part::bytes(bytes).file_name(name.clone());
            let part = match name.rsplit('.').next() {
                Some("mp4") => part.mime_str("video/mp4")?,
                Some("png") => part.mime_str("image/png")?,
                Some("jpg") => part.mime_str("image/jpeg")?,
                Some("gif") => part.mime_str("image/gif")?,
                Some("zip") => part.mime_str("application/zip")?,
                _ => part,
            };
            form = form.part(format!("files[{id}]"), part);
            let mut attachment = json!({"id":id,"filename":name});
            if !description.is_empty() {
                attachment["description"] = json!(truncate(description, 1024));
            }
            attachments.push(attachment);
        }
        payload["attachments"] = Value::Array(attachments);
        let form = form.text("payload_json", payload.to_string());
        let res = self
            .http
            .request(method, format!("{}{path}", self.base))
            .header("Authorization", format!("Bot {}", self.token))
            .multipart(form)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|e| e.without_url())?;
        Ok(res.json().await?)
    }
    pub async fn show_media_form(&self, v: &Interaction) -> Result<bool> {
        // Modal submissions may also carry the original message and share the button prefix.
        if v.kind != 3 {
            return Ok(false);
        }
        let key = v.data.custom_id.as_str();
        let Some(msg) = &v.message else {
            return Ok(false);
        };
        let is_scrapbook = key == "scrapbook:edit" || key.starts_with("scrapbook-edit-");
        let modal = if is_scrapbook || key == "image:edit" || key.starts_with("img-edit-") {
            let Some(file) = image_attachment(msg) else {
                self.acknowledge(v).await?;
                self.edit(v, "This message has no image to edit.").await?;
                return Ok(true);
            };
            let last = file
                .description
                .as_deref()
                .unwrap_or_default()
                .rsplit(" → ")
                .map(str::trim)
                .find(|part| !part.is_empty())
                .unwrap_or_default();
            let mut input = json!({"type":4,"style":2,"custom_id":"prompt","label":"Edit Prompt","placeholder":"Describe how to modify the image...","required":true,"max_length":1000});
            if !last.is_empty() {
                input["value"] = json!(truncate(last, 1000));
            }
            let prefix = if is_scrapbook { "scrapbook" } else { "image" };
            json!({"custom_id":format!("{prefix}:submit:{}",msg.id),
                "title":if is_scrapbook{"Edit Scrapbook Image"}else{"Edit Image"},
                "components":[{"type":1,"components":[input]}]})
        } else if let Some(modal) = Self::reroll_modal(msg, key) {
            modal
        } else {
            return Ok(false);
        };
        self.api(
            Method::POST,
            &format!("/interactions/{}/{}/callback", v.id, v.token),
            json!({"type":9,"data":modal}),
        )
        .await?;
        Ok(true)
    }

    pub async fn acknowledge(&self, v: &Interaction) -> Result<()> {
        self.api(
            Method::POST,
            &format!("/interactions/{}/{}/callback", v.id, v.token),
            json!({"type":5,"data":{"flags":if matches!(v.data.name,Some(CommandName::Media(kind)) if !kind.emoji()){0}else{64}}}),
        )
        .await?;
        Ok(())
    }
    pub async fn edit(&self, v: &Interaction, text: &str) -> Result<()> {
        if text.is_empty() {
            return Ok(());
        } // The handler already sent the attachment or cleared the reply.
        self.api(
            Method::PATCH,
            &self.original(v),
            json!({"content":truncate(text,2000),"allowed_mentions":{"parse":[]}}),
        )
        .await?;
        Ok(())
    }
}

pub enum Upload<'a> {
    Post(&'a str),
    Update(&'a str, &'a str),
    Reply(&'a Interaction),
}

pub fn emoji_action(key: &str) -> bool {
    key.starts_with("emoji-") || key.starts_with("gifemoji-") || key.starts_with("emoji:")
}

pub fn media_interaction(name: Option<CommandName>, key: &str) -> bool {
    matches!(name, Some(CommandName::Media(_)))
        || emoji_action(key)
        || key == "image:edit"
        || key.starts_with("image:submit:")
        || key.starts_with("img-edit-")
}

pub fn image_attachment(message: &Message) -> Option<&wire::Attachment> {
    message.attachments.iter().find(|file| {
        file.image()
            || file.filename.rsplit_once('.').is_some_and(|(_, ext)| {
                matches!(
                    ext.to_ascii_lowercase().as_str(),
                    "png" | "jpg" | "jpeg" | "gif" | "webp"
                )
            })
    })
}

pub fn edit_button(scrapbook: bool) -> Value {
    json!([{"type":1,"components":[{"type":2,"style":1,"label":"Edit","custom_id":if scrapbook{"scrapbook:edit"}else{"image:edit"}}]}])
}

pub fn truncate(text: &str, mut remaining: usize) -> &str {
    for (i, ch) in text.char_indices() {
        if ch.len_utf16() > remaining {
            return &text[..i];
        }
        remaining -= ch.len_utf16();
    }
    text
}

// Prefer a nearby line break, then a word boundary so a citation or
// number does not get cut in two. Fall back to UTF-16 for long runs.
pub fn chunk_message(text: &str) -> &str {
    let chunk = truncate(text, 2000);
    if chunk.len() == text.len() {
        return text;
    }
    let close = |(head, _): &(&str, &str)| head.encode_utf16().count() >= 1800;
    chunk
        .rsplit_once('\n')
        .filter(close)
        .or_else(|| chunk.rsplit_once(char::is_whitespace).filter(close))
        .map_or(chunk, |(head, _)| head)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn split_only_long_messages_and_prefer_a_nearby_newline() {
        let line = "🌲".repeat(900);
        assert_eq!(chunk_message(&format!("{line}\n{}", "a".repeat(200))), line);
        let whole = format!("{line}\n{}", "a".repeat(199));
        assert_eq!(chunk_message(&whole), whole);
        let source = "[Source](https://discord.com/channels/123456789012345678/987654321098765432/123456789012345678)";
        let report = format!(
            "Earlier events\n{}{source}",
            "several years later, ".repeat(91)
        );
        assert_eq!(report[chunk_message(&report).len()..].trim_start(), source);
        assert_eq!(
            chunk_message(&format!("x\n{}", "🌲".repeat(1000)))
                .encode_utf16()
                .count(),
            2000
        );
        assert_eq!(
            chunk_message(&format!("x{}", "🌲".repeat(1000)))
                .encode_utf16()
                .count(),
            1999
        );
    }
    #[test]
    fn only_media_controls_are_registered_and_routed_in_the_emoji_guild() {
        let raw = include_str!("commands.json");
        let list: Vec<Registration> = serde_json::from_str(raw).unwrap();
        assert_eq!(json!(list), serde_json::from_str::<Value>(raw).unwrap());
        assert_eq!(
            list.iter()
                .filter(|c| media_interaction(Some(c.name), ""))
                .map(|c| json!(c.name))
                .collect::<Vec<_>>(),
            ["img", "emoji", "gifemoji", "video", "gif"]
        );
        for key in [
            "gifemoji-reroll-modal-12",
            "image:edit",
            "img-edit-12",
            "emoji:save",
        ] {
            assert!(media_interaction(None, key));
        }
        for key in ["coding:account", "selffix:ship:5", "scrapbook:edit"] {
            assert!(!media_interaction(None, key));
        }
    }
}
