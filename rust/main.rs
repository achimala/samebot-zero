mod accounts;
mod archive;
mod automation;
mod chat;
mod claude;
mod computer;
mod contract;
mod decisions;
mod discord;
mod funding;
mod github;
mod history;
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
use logs::{Log, log, optional, reason};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use std::{env, time::Duration};
use twilight_gateway::{ConfigBuilder, Intents, Message, Shard, ShardId};

fn sha256_hex(id: &str) -> String {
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
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, sqlx::Type)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[sqlx(type_name = "text", rename_all = "SCREAMING_SNAKE_CASE")]
enum EventKind {
    Ready,
    MessageCreate,
    MessageUpdate,
    MessageDelete,
    MessageDeleteBulk,
    MessageReactionAdd,
    MessageReactionRemove,
    MessageReactionRemoveAll,
    MessageReactionRemoveEmoji,
    InteractionCreate,
    CodingLinked,
    Wake,
    Schedule,
    #[serde(other)]
    Ignored,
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
    tools: std::sync::Arc<contract::Tools>,
    fake_now: Option<chrono::DateTime<chrono::Utc>>,
    db: PgPool,
    channels: std::sync::Arc<std::sync::Mutex<std::collections::HashMap<String, input::Channel>>>,
    queued: std::sync::Arc<tokio::sync::Notify>,
    reconnected: std::sync::Arc<tokio::sync::Notify>,
    model: model::Model,
    subjects: media::Subjects,
    scrapbook_state: std::sync::Arc<std::sync::Mutex<scrapbook::Activity>>,
    http: reqwest::Client,
    discord: discord::Discord,
    owner_digest: String,
    guild: String,
    emoji_guild: String,
    home: String,
    archive: std::sync::Arc<Vec<String>>,
    snapshot_transfer: std::sync::Arc<tokio::sync::Mutex<()>>,
    test: bool,
}

impl Bot {
    // Ordinary Fakecord can run live chat alone. Only the opt-in history
    // trial also uses the provider for embeddings and hosted sessions.
    fn simulate_hosted(&self) -> bool {
        self.test && env_or("FAKECORD_HOSTED", "0") != "1"
    }

    async fn process(mut self, id: &str, channel: &str, kind: &str, v: Value) -> Result<()> {
        let kind = serde_json::from_value::<EventKind>(kind.into())?;
        if matches!(kind, EventKind::Wake | EventKind::Schedule) {
            self.origin = Origin::Scheduled;
        }
        match kind {
            EventKind::Ready
            | EventKind::Ignored
            | EventKind::MessageReactionRemove
            | EventKind::MessageReactionRemoveAll
            | EventKind::MessageReactionRemoveEmoji => anyhow::bail!("invalid queued event"),
            EventKind::CodingLinked => {
                let linked = funding::Linked::deserialize(v)?;
                self.post_proposal(channel, &linked.actor, &linked.request)
                    .await?;
            }
            EventKind::Wake => {
                self.wake(id, channel, serde_json::from_value(v)?).await?;
            }
            EventKind::Schedule => {
                self.scheduled(id, channel, serde_json::from_value(v)?)
                    .await?;
            }
            EventKind::MessageDelete | EventKind::MessageDeleteBulk => {
                let ids: Vec<String> = serde_json::from_value(v)?;
                self.erase_messages(channel, &ids).await?;
            }
            EventKind::MessageUpdate => {
                self.refresh_message(channel, &String::deserialize(v)?)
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
                    let link = self.invite(&v.actor()?.id, channel, request).await;
                    self.discord
                        .edit(&v, link.as_deref().unwrap_or("Account setup unavailable."))
                        .await?;
                    return link.map(drop);
                }
                let outcome = self
                    .once(id, async { Ok(json!(self.interact(channel, &v).await?)) })
                    .await;
                match outcome.and_then(|x| Ok(serde_json::from_value::<Option<String>>(x)?)) {
                    Ok(Some(text)) => self.discord.edit(&v, &text).await?,
                    Ok(None) => (),
                    Err(e) => {
                        optional(
                            Log::InteractionReplyFailed,
                            self.discord
                                .edit(&v, "couldn't complete that request.")
                                .await,
                        );
                        return Err(e);
                    }
                }
            }
        }
        Ok(())
    }
    async fn interact(&self, ch: &str, v: &wire::Interaction) -> Result<Option<String>> {
        let actor = &v.actor()?.id;
        let data = &v.data;
        let button = data.custom_id.as_str();
        if let Some(run) = button.strip_prefix("coding:run:") {
            return self.approve(run, ch, actor).await.map(Some);
        }
        if button.starts_with("selffix:") {
            return self.ship(ch, v).await.map(Some);
        }
        if data.name == Some(wire::CommandName::Debug) {
            let (count, context) = self.recent_context(ch, false).await?;
            if count == 0 {
                return Ok(Some("no context yet".into()));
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
            return Ok(Some(format!("```\n{tail}\n```")));
        }
        self.media(ch, v).await
    }
    async fn gateway(self, crashed: bool) -> Result<()> {
        let intents = Intents::GUILDS
            | Intents::GUILD_MESSAGES
            | Intents::GUILD_MESSAGE_REACTIONS
            | Intents::MESSAGE_CONTENT
            | Intents::DIRECT_MESSAGES
            | Intents::DIRECT_MESSAGE_REACTIONS;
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
                    log(Log::EventIngestFailed, json!({"error":e.to_string()}));
                }
            }
        });
        let mut ready = false;
        while let Some(frame) = shard.next().await {
            let raw = match frame {
                Ok(Message::Text(raw)) => raw,
                Ok(_) => continue,
                Err(e) => {
                    log(Log::GatewayError, json!({"error":e.to_string()}));
                    continue;
                }
            };
            #[derive(Deserialize)]
            struct Frame {
                t: Option<EventKind>,
                d: Value,
            }
            let event = match serde_json::from_str::<Frame>(&raw) {
                Ok(frame) => frame,
                Err(e) => {
                    log(
                        Log::GatewayError,
                        json!({"line":e.line(),"column":e.column()}),
                    );
                    continue;
                }
            };
            match event.t {
                Some(EventKind::Ready) if !ready => {
                    ready = true;
                    log(Log::Connected, json!({}));
                    let announcer = self.clone();
                    tokio::spawn(async move {
                        announcer.announce_deploy().await;
                    });
                    tokio::spawn(self.clone().jobs());
                    if !self.test || self.fake_now.is_some() || !self.archive.is_empty() {
                        tokio::spawn(self.clone().schedule());
                    }
                    let bot = self.clone();
                    tokio::spawn(async move {
                        if let Err(e) = bot.startup(crashed).await {
                            log(Log::StartupFailed, json!({"error":e.to_string()}));
                        }
                        bot.dispatch().await;
                    });
                }
                // A second READY means the previous gateway session couldn't
                // resume. Its missing events will not be replayed by Discord.
                Some(EventKind::Ready) => self.reconnected.notify_one(),
                Some(
                    kind @ (EventKind::MessageCreate
                    | EventKind::MessageUpdate
                    | EventKind::MessageDelete
                    | EventKind::MessageDeleteBulk
                    | EventKind::InteractionCreate
                    | EventKind::MessageReactionAdd
                    | EventKind::MessageReactionRemove
                    | EventKind::MessageReactionRemoveAll
                    | EventKind::MessageReactionRemoveEmoji),
                ) => {
                    tx.send((kind, event.d)).await?;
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
    let db = if test && env_or("FAKECORD_POSTGRES", "") != "docker" {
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
    let mut archive = Vec::new();
    for ch in env_or("HISTORY_CHANNELS", "")
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        history::id(ch)?;
        archive.push(ch.to_owned());
    }
    archive.sort();
    archive.dedup();
    let bot = Bot {
        archive: archive.into(),
        snapshot_transfer: Default::default(),
        origin: Origin::Chat,
        tools: contract::Tools::new()?.into(),
        fake_now: env::var("FAKECORD_NOW")
            .ok()
            .filter(|_| test)
            .map(|t| t.parse())
            .transpose()?,

        channels: Default::default(),
        subjects: Default::default(),
        scrapbook_state: Default::default(),
        model: model::Model::new(http.clone(), test)?,
        db: db.clone(),
        queued: Default::default(),
        reconnected: Default::default(),
        discord: discord::Discord::new(http.clone(), test)?,
        http,
        test,
        // Keep the group owner's numeric ID out of the public repository.
        owner_digest: if test {
            sha256_hex(&required("SAMEBOT_OWNER_ID")?)
        } else {
            include_str!("owner.sha256").trim().into()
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
