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
