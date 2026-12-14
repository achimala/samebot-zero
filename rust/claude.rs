//! Claude Managed Agents. Credentials are used on the API transport only.
use super::*;
use reqwest::{Method, multipart};

use jobs::Artifact;
#[derive(Deserialize, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Running,
    Starting,
    Rescheduling,
    Idle,
    #[serde(other)]
    Stopped,
}
impl State {
    pub fn active(&self) -> bool {
        matches!(self, Self::Running | Self::Starting | Self::Rescheduling)
    }
}
#[derive(Deserialize)]
pub struct Session {
    pub status: State,
    usage: Option<Usage>,
}
#[derive(Deserialize)]
struct Usage {
    list_cost: Option<Price>,
}
#[derive(Deserialize)]
struct Price {
    amount: String,
    currency: String,
}
impl Session {
    pub fn cents(&self) -> Option<i32> {
        let price = self.usage.as_ref()?.list_cost.as_ref()?;
        price
            .amount
            .parse()
            .ok()
            .filter(|n| *n >= 0 && price.currency == "USD")
    }
}

pub struct Client {
    http: reqwest::Client,
    base: String,
}
impl Client {
    pub fn new(test: bool, key: &str) -> Result<Self> {
        let mut headers = reqwest::header::HeaderMap::new();
        let mut auth = reqwest::header::HeaderValue::from_str(key)?;
        auth.set_sensitive(true);
        headers.insert("x-api-key", auth);
        headers.insert("anthropic-version", "2023-06-01".parse()?);
        headers.insert(
            "anthropic-beta",
            "managed-agents-2026-04-01,files-api-2025-04-14".parse()?,
        );
        let http = reqwest::Client::builder()
            .default_headers(headers)
            .timeout(Duration::from_secs(60))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let base = if test {
            format!("{}/claude/v1", required("FAKECORD_URL")?)
        } else {
            "https://api.anthropic.com/v1".into()
        };
        Ok(Self { http, base })
    }
    fn request(&self, method: Method, path: &str) -> reqwest::RequestBuilder {
        self.http.request(method, format!("{}/{path}", self.base))
    }
    async fn get<T: serde::de::DeserializeOwned>(&self, path: &str) -> reqwest::Result<T> {
        self.request(Method::GET, path)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await
    }
    async fn create(&self, path: &str, body: Value) -> Result<String> {
        #[derive(serde::Deserialize)]
        struct Created {
            id: String,
        }
        let item: Created = self
            .request(Method::POST, path)
            .json(&body)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(item.id)
    }
    pub async fn verify(&self) -> reqwest::Result<()> {
        #[derive(serde::Deserialize)]
        struct Agents {
            #[serde(rename = "data")]
            _agents: Vec<serde::de::IgnoredAny>,
        }
        self.get::<Agents>("agents?limit=1").await.map(|_| ())
    }
    pub async fn start(&self, archive: Vec<u8>, task: &str, cap: i32) -> Result<String> {
        let part = multipart::Part::bytes(archive)
            .file_name("source.tgz")
            .mime_str("application/gzip")?;
        let file: wire::Id = self
            .request(Method::POST, "files")
            .multipart(multipart::Form::new().part("file", part))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        let file_id = file.id;
        let session = self.create_session(&file_id, task, cap).await;
        optional(
            Log::ClaudeCleanupFailed,
            self.request(Method::DELETE, &format!("files/{file_id}"))
                .send()
                .await
                .and_then(reqwest::Response::error_for_status),
        );
        session
    }

    async fn create_session(&self, file_id: &str, task: &str, cap: i32) -> Result<String> {
        let system=include_str!("job.md")
            .replace("Inspect /workspace/logs.json first.", "No production logs or credentials are available. Use only the supplied public checkout and synthetic fixtures. Use the following paths instead of the repository defaults. Chromium can be installed with npx playwright install chromium.")
            .replace("/workspace/source.tgz","/mnt/session/uploads/source.tgz")
            .replace("/workspace/repo","/tmp/repo")
            .replace("/workspace/outputs","/mnt/session/outputs");
        let agent = self
            .create(
                "agents",
                json!({
                    "name":"Samebot coding",
                    "model":"claude-sonnet-4-6",
                    "system":system,
                    "tools":[{"type":"agent_toolset_20260401"}]
                }),
            )
            .await?;
        let environment=self.create("environments",json!({
            "name":"Samebot build",
            "config":{"type":"cloud","networking":{
                "type":"limited","allow_package_managers":true,
                "allowed_hosts":["static.rust-lang.org","sh.rustup.rs","cdn.playwright.dev","playwright.download.prss.microsoft.com"]
            }}
        })).await?;
        self.create(
                "sessions",
                json!({"agent":agent,"environment_id":environment,
                    "resources":[{"type":"file","file_id":file_id,"mount_path":"/source.tgz"}],
                    "budget":{"type":"limit","max_list_cost":{"amount":cap.to_string(),"currency":"USD"}},
                    "initial_events":[{"type":"user.message","content":[{"type":"text","text":task}]}]}),
            )
            .await
    }
    pub async fn poll(&self, session: &str) -> Result<Session> {
        Ok(self.get(&format!("sessions/{session}")).await?)
    }
    pub async fn artifacts(&self, session: &str) -> Result<Page<Artifact>> {
        #[derive(Deserialize)]
        struct File {
            id: String,
            filename: String,
        }
        let files: Page<File> = self
            .get(&format!("files?scope_id={session}&limit=100"))
            .await?;
        Ok(Page {
            data: files
                .data
                .into_iter()
                .map(|file| Artifact {
                    id: file.id,
                    path: format!("/workspace/outputs/{}", file.filename),
                })
                .collect(),
        })
    }
    pub fn download(&self, id: &str) -> reqwest::RequestBuilder {
        self.request(Method::GET, &format!("files/{id}/content"))
    }
    pub async fn archive(&self, session: &str) {
        optional(
            Log::ClaudeCleanupFailed,
            self.request(Method::POST, &format!("sessions/{session}/archive"))
                .json(&json!({}))
                .send()
                .await
                .and_then(reqwest::Response::error_for_status),
        );
    }
}
impl Bot {
    pub async fn claude_client(&self, run: &str) -> Result<(Client, i32)> {
        let r = sqlx::query!(
            "select r.actor,a.credential,r.cap from samebot.coding_runs r
             join samebot.coding_accounts a using(actor,provider,version)
             where r.id=$1 and r.provider='claude' and r.state='approved'",
            run
        )
        .fetch_one(&self.db)
        .await?;
        let secret = accounts::open(&r.actor, r.credential)?;
        Ok((Client::new(self.test, &secret)?, r.cap))
    }
}

#[cfg(test)]
#[tokio::test]
#[ignore = "paid Claude Managed Agents sandbox, public baseline only"]
async fn live_claude_artifacts() -> Result<()> {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let c = Client::new(false, &required("ANTHROPIC_API_KEY")?)?;
    c.verify().await?;
    let archive = std::process::Command::new("git")
        .args([
            "archive",
            "--format=tar.gz",
            "--prefix=samebot/",
            "9172683c247882fc9dc1bc2ad438e9c073fa9527",
        ])
        .output()?;
    ensure!(archive.status.success(), "public baseline unavailable");
    let session=c.start(archive.stdout,"Change the label on the generated image Edit button to 'Edit image'. Compare a scripted /img in fakecord before and after. This is an isolated exercise, never publish. The /mnt/session paths in your instructions replace /workspace in the documentation. Use npx playwright install chromium if needed.",500).await?;
    for _ in 0..100 {
        tokio::time::sleep(Duration::from_secs(10)).await;
        let info = c.poll(&session).await?;
        println!("{:?} {:?} cents", info.status, info.cents());
        if info.status != State::Idle {
            continue;
        }
        let files = c.artifacts(&session).await?;
        let out = std::path::Path::new("fakecord-out/claude-probe");
        std::fs::create_dir_all(out)?;
        for name in ["before.mp4", "after.mp4", "change.json"] {
            let item = files
                .data
                .iter()
                .find(|f| f.path == format!("/workspace/outputs/{name}"))
                .context("missing output")?;
            let data = c
                .download(&item.id)
                .send()
                .await?
                .error_for_status()?
                .bytes()
                .await?;
            ensure!(
                if name.ends_with("mp4") {
                    data.get(4..8) == Some(b"ftyp")
                } else {
                    serde_json::from_slice::<github::Change>(&data).is_ok()
                },
                "bad artifact"
            );
            std::fs::write(out.join(name), data)?;
        }
        c.archive(&session).await;
        return Ok(());
    }
    anyhow::bail!("Claude test timed out")
}
