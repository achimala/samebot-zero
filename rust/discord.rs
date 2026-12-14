use super::*;
use reqwest::Method;
#[derive(Clone)]
pub struct Discord {
    http: reqwest::Client,
    base: String,
    token: String,
    pub id: String,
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
    pub async fn api(&self, method: Method, path: &str, data: Value) -> Result<Value> {
        let mut retries = 3;
        loop {
            let mut req = self
                .http
                .request(method.clone(), format!("{}{path}", self.base))
                .header("Authorization", format!("Bot {}", self.token));
            if !data.is_null() {
                req = req.json(&data);
            }
            let response = req.send().await.map_err(|e| e.without_url())?;
            let status = response.status();
            if status.as_u16() == 429 && retries > 0 {
                retries -= 1;
                let body: Value = response.json().await.map_err(reqwest::Error::without_url)?;
                let delay = body["retry_after"]
                    .as_f64()
                    .context("missing Discord retry_after")?;
                tokio::time::sleep(Duration::try_from_secs_f64(delay)?).await;
                continue;
            }
            let response = response
                .error_for_status()
                .map_err(reqwest::Error::without_url)?;
            if status == reqwest::StatusCode::NO_CONTENT {
                return Ok(Value::Null);
            }
            ensure!(status.is_success(), "unexpected Discord status {status}");
            return Ok(response.json().await.map_err(reqwest::Error::without_url)?);
        }
    }
    pub async fn register(&self, guild: &str, emoji_guild: &str) -> Result<()> {
        let commands: Vec<Value> = serde_json::from_str(include_str!("commands.json"))?;
        self.api(
            Method::PUT,
            &format!("/applications/{}/guilds/{guild}/commands", self.id),
            json!(commands),
        )
        .await?;
        if guild != emoji_guild {
            let media = commands.into_iter().filter(media_interaction).collect();
            if let Err(e) = self
                .api(
                    Method::PUT,
                    &format!("/applications/{}/guilds/{emoji_guild}/commands", self.id),
                    Value::Array(media),
                )
                .await
            {
                log(
                    40,
                    "emoji guild registration failed",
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

    pub fn original(&self, v: &Value) -> String {
        format!("/webhooks/{}/{}/messages/@original", self.id, s(v, "token"))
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
            Upload::Post(ch) | Upload::Scheduled(ch, _) => {
                (Method::POST, format!("/channels/{ch}/messages"))
            }
            Upload::Update(ch, id) => (Method::PATCH, format!("/channels/{ch}/messages/{id}")),
            Upload::Reply(v) => (Method::PATCH, self.original(v)),
        };
        let part = reqwest::multipart::Part::bytes(data).file_name(name.to_string());
        let part = match name.rsplit('.').next() {
            Some("mp4") => part.mime_str("video/mp4")?,
            Some("png") => part.mime_str("image/png")?,
            Some("jpg") => part.mime_str("image/jpeg")?,
            Some("gif") => part.mime_str("image/gif")?,
            _ => part,
        };
        let mut payload =
            json!({"content":caption,"components":components,"allowed_mentions":{"parse":[]}});
        if let Upload::Scheduled(_, nonce) = target {
            payload["nonce"] = json!(nonce);
            payload["enforce_nonce"] = json!(true);
        }
        payload["attachments"] = json!([{"id":0,"filename":name}]);
        if !description.is_empty() {
            payload["attachments"][0]["description"] = json!(truncate(description, 1024));
        }
        let form = reqwest::multipart::Form::new()
            .part("files[0]", part)
            .text("payload_json", payload.to_string());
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
    pub async fn show_media_form(&self, v: &Value) -> Result<bool> {
        // Modal submissions may also carry the original message and share the button prefix.
        if v["type"] != 3 {
            return Ok(false);
        }
        let key = s(&v["data"], "custom_id");
        let msg = &v["message"];
        let is_scrapbook = key == "scrapbook:edit" || key.starts_with("scrapbook-edit-");
        let modal = if is_scrapbook || key == "image:edit" || key.starts_with("img-edit-") {
            let Some(file) = image_attachment(msg) else {
                self.acknowledge(v).await?;
                self.edit(v, "This message has no image to edit.").await?;
                return Ok(true);
            };
            let last = s(file, "description")
                .rsplit(" → ")
                .map(str::trim)
                .find(|part| !part.is_empty())
                .unwrap_or_default();
            let mut input = json!({"type":4,"style":2,"custom_id":"prompt","label":"Edit Prompt","placeholder":"Describe how to modify the image...","required":true,"max_length":1000});
            if !last.is_empty() {
                input["value"] = json!(truncate(last, 1000));
            }
            let prefix = if is_scrapbook { "scrapbook" } else { "image" };
            json!({"custom_id":format!("{prefix}:submit:{}",s(msg,"id")),
                "title":if is_scrapbook{"Edit Scrapbook Image"}else{"Edit Image"},
                "components":[{"type":1,"components":[input]}]})
        } else if let Some(modal) = Self::reroll_modal(msg, key) {
            modal
        } else {
            return Ok(false);
        };
        self.api(
            Method::POST,
            &format!("/interactions/{}/{}/callback", s(v, "id"), s(v, "token")),
            json!({"type":9,"data":modal}),
        )
        .await?;
        Ok(true)
    }

    pub async fn acknowledge(&self, v: &Value) -> Result<()> {
        self.api(
            Method::POST,
            &format!("/interactions/{}/{}/callback", s(v, "id"), s(v, "token")),
            json!({"type":5,"data":{"flags":if matches!(s(&v["data"],"name"),"img"|"video"|"gif"){0}else{64}}}),
        )
        .await?;
        Ok(())
    }
    pub async fn edit(&self, v: &Value, text: &str) -> Result<()> {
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
    Scheduled(&'a str, &'a str),
    Update(&'a str, &'a str),
    Reply(&'a Value),
}

pub fn emoji_action(key: &str) -> bool {
    key.starts_with("emoji-") || key.starts_with("gifemoji-") || key.starts_with("emoji:")
}

pub fn media_interaction(data: &Value) -> bool {
    let key = s(data, "custom_id");
    matches!(
        s(data, "name"),
        "img" | "gif" | "video" | "emoji" | "gifemoji"
    ) || emoji_action(key)
        || key == "image:edit"
        || key.starts_with("image:submit:")
        || key.starts_with("img-edit-")
}

pub fn image_attachment(message: &Value) -> Option<&Value> {
    message["attachments"].as_array()?.iter().find(|file| {
        s(file, "content_type").starts_with("image/")
            || s(file, "filename")
                .rsplit_once('.')
                .is_some_and(|(_, ext)| {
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

// Keep paragraphs intact when the last newline is close to Discord's limit.
pub fn chunk_message(text: &str) -> &str {
    let chunk = truncate(text, 2000);
    if chunk.len() < text.len()
        && let Some((head, _)) = chunk.rsplit_once('\n')
        && head.encode_utf16().count() >= 1800
    {
        return head;
    }
    chunk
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
        let list: Vec<Value> = serde_json::from_str(include_str!("commands.json")).unwrap();
        assert_eq!(
            list.iter()
                .filter(|c| media_interaction(c))
                .map(|v| s(v, "name"))
                .collect::<Vec<_>>(),
            ["img", "emoji", "gifemoji", "video", "gif"]
        );
        for key in [
            "gifemoji-reroll-modal-12",
            "image:edit",
            "img-edit-12",
            "emoji:save",
        ] {
            assert!(media_interaction(&json!({"custom_id":key})));
        }
        for key in ["coding:account", "selffix:ship:5", "scrapbook:edit"] {
            assert!(!media_interaction(&json!({"custom_id":key})));
        }
    }
}
