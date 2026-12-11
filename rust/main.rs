mod chat;
mod decisions;
mod discord;
mod github;
mod jobs;
mod media;
mod memory;
mod model;
mod store;
mod tools;
use anyhow::{Context, Result, ensure};
use futures_util::StreamExt;
use serde_json::{Value, json};
use sqlx::PgPool;
use std::{env, time::Duration};
use twilight_gateway::{ConfigBuilder, Intents, Message, Shard, ShardId};

fn env_or(key: &str, fallback: &str) -> String {
    env::var(key).unwrap_or_else(|_| fallback.into())
}
fn required(key: &str) -> Result<String> {
    env::var(key)
        .ok()
        .filter(|s| !s.is_empty())
        .with_context(|| format!("missing {key}"))
}
fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}
fn clip(t: &str, limit: usize) -> String {
    t.chars().take(limit).collect()
}
fn log(level: i32, msg: &str, fields: Value) {
    let mut data = fields;
    data["level"] = json!(level);
    data["msg"] = json!(msg);
    println!("{data}");
}
#[derive(Clone)]
struct Bot {
    db: PgPool,
    model: model::Model,
    http: reqwest::Client,
    discord: discord::Discord,
    owner: String,
    guild: String,
    home: String,
    test: bool,
}

impl Bot {
    async fn process(&self, id: &str, channel: &str, kind: &str, v: Value) -> Result<()> {
        if kind == "MESSAGE_CREATE" {
            if !self.command(id, channel, &v).await? {
                self.chat(id, channel, &v).await?;
            }
        } else if kind == "MESSAGE_REACTION_ADD" {
            self.once(id, async {
                self.reaction(channel, &v).await?;
                Ok(json!(true))
            })
            .await?;
        } else if kind == "INTERACTION_CREATE" {
            let outcome = self
                .once(id, async { Ok(json!(self.interact(channel, &v).await?)) })
                .await;
            let outcome = outcome.map(|x| x.as_str().unwrap_or_default().to_owned());
            self.discord
                .edit(
                    &v,
                    outcome
                        .as_deref()
                        .unwrap_or("couldn't complete that request."),
                )
                .await?;
            outcome?;
        }
        Ok(())
    }
    async fn interact(&self, ch: &str, v: &Value) -> Result<String> {
        let actor = s(&v["member"]["user"], "id");
        let data = &v["data"];
        let button = s(data, "custom_id");
        if button.starts_with("selffix:") {
            return self.ship(ch, button, actor).await;
        }
        if data["name"] == "debug" {
            return self.history(ch, "").await;
        }
        self.media(ch, actor, v).await
    }
    async fn gateway(self) -> Result<()> {
        let intents = Intents::GUILDS
            | Intents::GUILD_MESSAGES
            | Intents::GUILD_MESSAGE_REACTIONS
            | Intents::MESSAGE_CONTENT
            | Intents::DIRECT_MESSAGES;
        let mut config = ConfigBuilder::new(required("DISCORD_TOKEN")?, intents);
        if self.test {
            config = config.proxy_url(format!(
                "{}/gateway",
                required("FAKECORD_URL")?.replacen("http", "ws", 1)
            ));
        }
        let mut shard = Shard::with_config(ShardId::ONE, config.build());
        let (tx, mut rx) = tokio::sync::mpsc::channel::<(String, Value)>(512);
        let worker = self.clone();
        tokio::spawn(async move {
            while let Some((kind, data)) = rx.recv().await {
                if let Err(e) = worker.ingest(&kind, data).await {
                    log(50, "event ingest failed", json!({"error":e.to_string()}));
                }
            }
        });
        let mut ready = false;
        while let Some(frame) = shard.next().await {
            let raw = match frame {
                Ok(Message::Text(raw)) => raw,
                Ok(_) => continue,
                Err(e) => {
                    log(40, "gateway error", json!({"error":e.to_string()}));
                    continue;
                }
            };
            let event: Value = serde_json::from_str(&raw)?;
            let kind = s(&event, "t");
            match kind {
                "READY" if !ready => {
                    ready = true;
                    log(30, "Connected to Discord", json!({}));
                    tokio::spawn(self.clone().jobs());
                    let bot = self.clone();
                    tokio::spawn(async move {
                        bot.dispatch().await;
                    });
                }
                "MESSAGE_CREATE" | "INTERACTION_CREATE" | "MESSAGE_REACTION_ADD" => {
                    tx.send((kind.to_owned(), event["d"].clone())).await?;
                }
                _ => {}
            }
        }
        anyhow::bail!("gateway closed")
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let test = env_or("SAMEBOT_TEST", "0") == "1";
    if test {
        ensure!(
            required("FAKECORD_URL")?.starts_with("http://127.0.0.1:")
                && required("SUPABASE_DB_CONNECTION_URI")?.contains("@127.0.0.1:"),
            "fakecord needs local endpoints"
        );
    }
    let http = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(100))
        .build()?;
    let options: sqlx::postgres::PgConnectOptions =
        required("SUPABASE_DB_CONNECTION_URI")?.parse()?;
    let db = if test {
        sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await?
    } else {
        PgPool::connect_with(options).await?
    };
    let mut lock = if test {
        sqlx::raw_sql("deallocate all").execute(&db).await?;
        None
    } else {
        let mut c = db.acquire().await?;
        sqlx::query("select pg_advisory_lock(721800312)")
            .execute(&mut *c)
            .await?;
        Some(c)
    };
    sqlx::raw_sql(include_str!("schema.sql"))
        .execute(&db)
        .await?;
    let bot = Bot {
        model: model::Model::new(http.clone(), test)?,
        db,
        discord: discord::Discord::new(http.clone(), test)?,
        http,
        test,
        owner: env_or("SAMEBOT_OWNER_ID", ""),
        guild: required("MAIN_GUILD_ID")?,
        home: required("MAIN_CHANNEL_ID")?,
    };
    bot.discord.register(&bot.guild).await?;
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    tokio::select! {
    result=bot.gateway()=>result,
    _=term.recv()=>Ok(()),
    _=tokio::signal::ctrl_c()=>Ok(()),
    lost=async {loop{tokio::time::sleep(Duration::from_secs(10)).await;if let Some(c)=lock.as_mut(){sqlx::query("select 1").execute(&mut **c).await?;}}}=>lost
    }
}
