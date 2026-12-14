mod accounts;
mod automation;
mod chat;
mod claude;
mod computer;
mod contract;
mod decisions;
mod discord;
mod funding;
mod github;
mod input;
mod jobs;
mod lease;
mod logs;
mod media;
mod memory;
mod model;
mod schedule;
mod scrapbook;
mod store;
mod tools;
mod wire;
use anyhow::{Context, Result, ensure};
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use std::{env, time::Duration};
use twilight_gateway::{ConfigBuilder, Intents, Message, Shard, ShardId};

// Keep the group owner's numeric ID out of this public repository.
fn owner_digest(id: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(id.as_bytes()))
}
fn env_or(key: &str, fallback: &str) -> String {
    env::var(key).unwrap_or_else(|_| fallback.into())
}
fn required(key: &str) -> Result<String> {
    env::var(key)
        .ok()
        .filter(|s| !s.is_empty())
        .with_context(|| format!("missing {key}"))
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
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, sqlx::Type)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[sqlx(type_name = "text", rename_all = "SCREAMING_SNAKE_CASE")]
enum EventKind {
    MessageCreate,
    MessageReactionAdd,
    InteractionCreate,
    CodingLinked,
    Wake,
    Schedule,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Origin {
    Chat,
    Scheduled,
}
#[derive(Deserialize)]
struct Page<T> {
    data: Vec<T>,
}
#[derive(Clone)]
struct Bot {
    origin: Origin,
    db: PgPool,
    channels: std::sync::Arc<std::sync::Mutex<std::collections::HashMap<String, input::Channel>>>,
    queued: std::sync::Arc<tokio::sync::Notify>,
    model: model::Model,
    subjects: media::Subjects,
    scrapbook_state: std::sync::Arc<std::sync::Mutex<scrapbook::Activity>>,
    http: reqwest::Client,
    discord: discord::Discord,
    owner_digest: String,
    guild: String,
    emoji_guild: String,
    home: String,
    test: bool,
}

impl Bot {
    async fn process(&self, id: &str, channel: &str, kind: &str, v: Value) -> Result<()> {
        match serde_json::from_value::<EventKind>(kind.into())? {
            EventKind::CodingLinked => {
                let linked = funding::Linked::deserialize(v)?;
                self.post_proposal(channel, &linked.actor, &linked.request)
                    .await?;
            }
            EventKind::Wake => {
                Self {
                    origin: Origin::Scheduled,
                    ..self.clone()
                }
                .wake(id, channel, serde_json::from_value(v)?)
                .await?;
            }
            EventKind::Schedule => {
                self.scheduled(id, channel, serde_json::from_value(v)?)
                    .await?;
            }
            EventKind::MessageCreate => {
                let v = serde_json::from_value(v)?;
                if !self.handle_feedback(id, channel, &v).await? {
                    self.chat(id, channel, v).await?;
                }
            }
            EventKind::MessageReactionAdd => {
                self.once(id, async {
                    self.reaction(channel, &serde_json::from_value(v)?).await?;
                    Ok(json!(true))
                })
                .await?;
            }
            EventKind::InteractionCreate => {
                let v: wire::Interaction = serde_json::from_value(v)?;
                let request = v.data.custom_id.strip_prefix("coding:connect:");
                if request.is_some()
                    || v.data.custom_id == "coding:account"
                    || v.data.name == Some(wire::CommandName::Coding)
                {
                    let link = self
                        .invite(&v.actor()?.id, channel, request)
                        .await
                        .unwrap_or_else(|_| "Account setup unavailable.".into());
                    return self.discord.edit(&v, &link).await;
                }
                let outcome = self
                    .once(id, async { Ok(json!(self.interact(channel, &v).await?)) })
                    .await;
                let outcome = outcome.and_then(|x| Ok(serde_json::from_value::<String>(x)?));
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
        }
        Ok(())
    }
    async fn interact(&self, ch: &str, v: &wire::Interaction) -> Result<String> {
        let actor = &v.actor()?.id;
        let data = &v.data;
        let button = data.custom_id.as_str();
        if let Some(run) = button.strip_prefix("coding:run:") {
            return self.approve(run, ch, actor).await;
        }
        if button.starts_with("selffix:") {
            return self.ship(ch, v).await;
        }
        if data.name == Some(wire::CommandName::Debug) {
            let (count, context) = self.recent_context(ch, false).await?;
            if count == 0 {
                return Ok("no context yet".into());
            }
            let emojis = self.emoji_names().await?.join(", ");
            let text = format!(
                "=== CONTEXT ({count} messages) ===\n{context}\n\n=== EMOJI ===\n{}",
                if emojis.is_empty() { "(none)" } else { &emojis }
            );
            let mut units = 0;
            let tail = text
                .char_indices()
                .rev()
                .find_map(|(i, c)| {
                    units += c.len_utf16();
                    (units > 1900).then_some(&text[i + c.len_utf8()..])
                })
                .unwrap_or(&text);
            return Ok(format!("```\n{tail}\n```"));
        }
        self.media(ch, actor, v).await
    }
    async fn gateway(self, crashed: bool) -> Result<()> {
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
        let (tx, mut rx) = tokio::sync::mpsc::channel::<(EventKind, Value)>(512);
        let worker = self.clone();
        tokio::spawn(async move {
            while let Some((kind, data)) = rx.recv().await {
                if let Err(e) = worker.ingest(kind, data).await {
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
            #[derive(Deserialize)]
            struct Frame {
                t: Option<String>,
                d: Value,
            }
            let event: Frame = serde_json::from_str(&raw)?;
            let Some(kind) = event.t.as_deref() else {
                continue;
            };
            match kind {
                "READY" if !ready => {
                    ready = true;
                    log(30, "Connected to Discord", json!({}));
                    let announcer = self.clone();
                    tokio::spawn(async move {
                        announcer.announce_deploy().await;
                    });
                    tokio::spawn(self.clone().jobs());
                    if !self.test || env::var("FAKECORD_NOW").is_ok() {
                        tokio::spawn(self.clone().schedule());
                    }
                    let bot = self.clone();
                    tokio::spawn(async move {
                        if let Err(e) = bot.startup(crashed).await {
                            log(
                                40,
                                "startup backfill or greeting failed",
                                json!({"error":e.to_string()}),
                            );
                        }
                        bot.dispatch().await;
                    });
                }
                "MESSAGE_CREATE" | "INTERACTION_CREATE" | "MESSAGE_REACTION_ADD" => {
                    tx.send((serde_json::from_value(kind.into())?, event.d))
                        .await?;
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
    let options: sqlx::postgres::PgConnectOptions = required("SUPABASE_DB_CONNECTION_URI")?
        .replace("postgresql+psycopg://", "postgresql://")
        .parse::<sqlx::postgres::PgConnectOptions>()?
        .statement_cache_capacity(0);
    let db = if test {
        sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await?
    } else {
        PgPool::connect_with(options).await?
    };
    if test {
        sqlx::raw_sql("deallocate all").execute(&db).await?;
    }
    sqlx::raw_sql(include_str!("schema.sql"))
        .execute(&db)
        .await?;
    if env_or("SAMEBOT_ACCOUNTS_WEB", "0") == "1" {
        return accounts::serve(db, test).await;
    }
    if test && env::var("CODING_ORIGIN").is_ok() {
        tokio::spawn(accounts::serve(db.clone(), true));
    }
    let bot = Bot {
        origin: Origin::Chat,
        channels: Default::default(),
        subjects: Default::default(),
        scrapbook_state: Default::default(),
        model: model::Model::new(http.clone(), test)?,
        db: db.clone(),
        queued: Default::default(),
        discord: discord::Discord::new(http.clone(), test)?,
        http,
        test,
        owner_digest: if test {
            owner_digest(&required("SAMEBOT_OWNER_ID")?)
        } else {
            "e18aa08cf51e3af6b1ecb0627b1d99e86daebf97dd66b25b10acafa4099bf76c".into()
        },
        emoji_guild: env_or("EMOJI_GUILD_ID", &required("MAIN_GUILD_ID")?),
        guild: required("MAIN_GUILD_ID")?,
        home: required("MAIN_CHANNEL_ID")?,
    };
    let lease = lease::acquire(&db).await?;
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let result = tokio::select! {
        result=async{bot.discord.register(&bot.guild, &bot.emoji_guild).await?;bot.gateway(lease.crashed).await}=>result,
        _=term.recv()=>Ok(()),
        _=tokio::signal::ctrl_c()=>Ok(()),
        lost=lease.renew(&db)=>lost
    };
    if result.is_ok() {
        lease.release(&db).await?;
    }
    result
}
