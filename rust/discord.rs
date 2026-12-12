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
        for _ in 0..4 {
            let mut req = self
                .http
                .request(method.clone(), format!("{}{path}", self.base))
                .header("Authorization", format!("Bot {}", self.token));
            if !data.is_null() {
                req = req.json(&data);
            }
            let response = req.send().await.map_err(|e| e.without_url())?;
            let status = response.status();
            let body: Value = response.json().await.unwrap_or_default();
            if status.as_u16() == 429 {
                tokio::time::sleep(Duration::from_secs_f64(
                    body["retry_after"].as_f64().unwrap_or(1.).clamp(0.1, 60.),
                ))
                .await;
                continue;
            }
            ensure!(
                status.is_success(),
                "Discord {method} {status}: {}",
                s(&body, "message")
            );
            return Ok(body);
        }
        anyhow::bail!("Discord rate limited")
    }
    pub async fn register(&self, guild: &str) -> Result<()> {
        self.api(
            Method::PUT,
            &format!("/applications/{}/guilds/{guild}/commands", self.id),
            serde_json::from_str(include_str!("commands.json"))?,
        )
        .await?;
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
        let part = reqwest::multipart::Part::bytes(data).file_name(name.to_string());
        let part = if name.ends_with(".mp4") {
            part.mime_str("video/mp4")?
        } else {
            part
        };
        let mut payload =
            json!({"content":caption,"components":components,"allowed_mentions":{"parse":[]}});
        if !description.is_empty() {
            payload["attachments"] = json!([{"id":0,"filename":name,"description":description}]);
        }
        let form = reqwest::multipart::Form::new()
            .part("files[0]", part)
            .text("payload_json", payload.to_string());
        let res = self
            .http
            .post(format!("{}/channels/{ch}/messages", self.base))
            .header("Authorization", format!("Bot {}", self.token))
            .multipart(form)
            .send()
            .await?
            .error_for_status()?;
        Ok(res.json().await?)
    }
    pub async fn edit_form(&self, v: &Value) -> Result<()> {
        let form = json!({"type":9,"data":{
            "custom_id":format!("image:submit:{}",s(&v["message"],"id")),
            "title":"Edit image",
            "components":[{"type":1,"components":[{
                "type":4,"style":2,"custom_id":"prompt","label":"What should change?","required":true,"max_length":1500
            }]}]
        }});
        self.api(
            Method::POST,
            &format!("/interactions/{}/{}/callback", s(v, "id"), s(v, "token")),
            form,
        )
        .await?;
        Ok(())
    }
    pub async fn acknowledge(&self, v: &Value) -> Result<()> {
        self.api(
            Method::POST,
            &format!("/interactions/{}/{}/callback", s(v, "id"), s(v, "token")),
            json!({"type":5,"data":{"flags":64}}),
        )
        .await?;
        Ok(())
    }
    pub async fn edit(&self, v: &Value, text: &str) -> Result<()> {
        self.api(
            Method::PATCH,
            &format!("/webhooks/{}/{}/messages/@original", self.id, s(v, "token")),
            json!({"content":clip(text,1800),"allowed_mentions":{"parse":[]}}),
        )
        .await?;
        Ok(())
    }
}
