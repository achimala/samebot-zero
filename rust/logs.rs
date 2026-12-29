//! Read-only worker diagnostics. Neither a chat completion nor a hosted job gets
//! credentials, raw exception text, private Discord identifiers or message bodies.
use super::*;
use chrono::{DateTime, TimeDelta, Utc};

const WORKER: &str = "srv-d4gk1v95pdvs738l9160";
const ACCOUNTS: &str = "srv-dceaht59el5s73a2crb0";
const OWNER: &str = "tea-d4gjus95pdvs738l6vv0";

use contract::{Level, LogKind, Logs};

// Same vocabulary for the worker and the public log filter. Unknown messages
// may contain private data and fail deserialization.
macro_rules! messages {
    ($($event:ident = $level:literal, $msg:literal;)+) => {
        #[derive(Deserialize,PartialEq,Copy,Clone)]
        pub enum Log { $(#[serde(rename = $msg)] $event,)+ }
        impl Log {
            fn fields(self) -> (u8, &'static str) {
                match self { $(Self::$event => ($level, $msg),)+ }
            }
        }
    };
}
messages! {
    AccountSetupFailed = 40, "account setup failed";
    AnnounceDeployFailed = 40, "could not announce deployment";
    ArchiveAttached = 30, "history snapshot attached";
    PrivateCleanupFailed = 40, "private session cleanup failed";
    ArchiveFailed = 40, "history scan failed";
    ArchiveComplete = 30, "history scan complete";
    InferenceStarted = 30, "research inference dispatched";
    InferenceFinished = 30, "research inference settled";
    InferenceReplayed = 30, "research inference recovered";
    InferenceUnknown = 40, "unconfirmed research inference";
    BackfillFailed = 40, "backfill failed";
    BuildSuccessful = 30, "==> Build successful";
    ChannelLookupFailed = 40, "channel lookup failed";
    TweetLookup = 30, "public post lookup";
    ChatPrepared = 30, "chat prepared";
    ClaudeCleanupFailed = 40, "Claude cleanup failed";
    Connected = 30, "Connected to Discord";
    DecisionFailed = 40, "decision failed";
    EmbeddingFailed = 40, "embedding failed";
    EmojiGuildRegistrationFailed = 40, "emoji guild registration failed";
    EmojiLookupFailed = 40, "emoji lookup failed";
    EmojiNotificationFailed = 40, "emoji notification failed";
    EmojiSaveFailed = 40, "emoji save failed";
    EventCompletionFailed = 50, "event completion failed";
    EventFailed = 50, "event failed";
    EventIngestFailed = 50, "event ingest failed";
    FailedToSendMessage = 40, "Failed to send message";
    FollowUpDecision = 30, "follow-up decision";
    GatewayError = 40, "gateway error";
    HistoryFailed = 40, "history read failed";
    HistoryPage = 30, "history page read";
    HistoryRetry = 30, "Discord search retry";
    HistoryBudget = 30, "quick history allowance used";
    HistoryLimited = 40, "history coverage limited";
    ImageHistoryFailed = 40, "image history failed";
    InteractionReplyFailed = 40, "interaction reply failed";
    JobFailed = 50, "job failed";
    JobNotificationFailed = 40, "job notification failed";
    JobQueueUnavailable = 50, "job queue unavailable";
    JobStateWriteFailed = 40, "job state write failed";
    LeaseClaimFailed = 40, "lease claim failed, retrying";
    LeaseClaimTimedOut = 40, "lease claim timed out, retrying";
    LeaseRenewalFailed = 40, "lease renewal failed, retrying";
    MediaGenerationFailed = 40, "media generation failed";
    MediaPlaceholderFailed = 40, "media placeholder failed";
    MemoryConsolidationFailed = 40, "memory consolidation failed";
    MemoryLookupFailed = 40, "memory lookup failed";
    ModelRequestRejected = 40, "model request rejected";
    ModelUsage = 30, "model usage";
    OpaqueEmoji = 40, "Emoji came back without transparency";
    PollFailed = 40, "poll failed";
    PrDescriptionUpdateFailed = 40, "PR description update failed";
    QueueClaimFailed = 50, "queue claim failed";
    QueueRecoveryFailed = 50, "queue recovery failed";
    QueueStopped = 50, "queue stopped";
    ReactionCleanupFailed = 40, "reaction cleanup failed";
    ReactionFailed = 40, "could not react";
    ReadDeploymentsFailed = 40, "could not read pending deployments";
    ReferenceLookupFailed = 40, "reference lookup failed";
    ReplyLookupFailed = 40, "reply lookup failed";
    RetiringReviewControlsFailed = 40, "retiring review controls failed";
    ScheduleFailed = 40, "schedule failed";
    ScrapbookDetectionFailed = 40, "scrapbook detection failed";
    ScrapbookIllustrationUnavailable = 40, "scrapbook illustration unavailable";
    SocketReplay = 40, "lost socket, replaying full request over HTTP";
    SocketReset = 40, "socket reset";
    SpecialResponseFailed = 40, "special response failed";
    StartupFailed = 40, "startup backfill or greeting failed";
    ThreadCreationFailed = 40, "thread creation failed";
    ThreadHistoryFailed = 40, "thread history failed";
    ToolFailed = 40, "tool failed";
    TypingFailed = 40, "typing failed";
    WaitingForDiscordLease = 30, "waiting for Discord lease";
}

// Best-effort work must leave a diagnostic without copying URLs, credentials or provider text.
pub fn optional<T, E: Into<anyhow::Error>>(msg: Log, result: Result<T, E>) -> Option<T> {
    result
        .map_err(|e| {
            let e = e.into();
            log(msg, json!({"error":reason(&e)}));
        })
        .ok()
}
pub fn reason(e: &anyhow::Error) -> String {
    if e.is::<tokio::time::error::Elapsed>() {
        return "timed out".into();
    }
    if let Some(http) = e.downcast_ref::<reqwest::Error>() {
        match http.status() {
            Some(status) => format!("HTTP {status}"),
            None if http.is_timeout() => "request timed out".into(),
            None if http.is_decode() => "invalid response".into(),
            None => "connection failed".into(),
        }
    } else if e.is::<sqlx::Error>() {
        "database error".into()
    } else if e.is::<serde_json::Error>() {
        "invalid JSON".into()
    } else {
        "could not confirm the result".into()
    }
}
const RECENT_LOG_LIMIT: usize = 200;
static RECENT_LOGS: std::sync::OnceLock<std::sync::Mutex<std::collections::VecDeque<String>>> =
    std::sync::OnceLock::new();

pub fn recent_lines() -> String {
    let ring = RECENT_LOGS.get_or_init(Default::default);
    let guard = ring.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_empty() {
        "no live log lines recorded yet".into()
    } else {
        guard.iter().cloned().collect::<Vec<_>>().join("\n")
    }
}

pub fn log(event: Log, fields: Value) {
    let (level, msg) = event.fields();
    let mut data = fields;
    data["level"] = json!(level);
    data["msg"] = json!(msg);
    let line = data.to_string();
    println!("{line}");
    let row = Row {
        timestamp: Utc::now().to_rfc3339(),
        message: line,
    };
    if let Some(diag) = diagnostic(&row) {
        let formatted = format_line(&diag);
        let ring = RECENT_LOGS.get_or_init(Default::default);
        let mut guard = ring.lock().unwrap_or_else(|e| e.into_inner());
        if guard.len() >= RECENT_LOG_LIMIT {
            guard.pop_front();
        }
        guard.push_back(formatted);
    }
}

#[derive(Deserialize)]
struct LogPage {
    logs: Vec<Row>,
    #[serde(rename = "hasMore", default)]
    has_more: bool,
}
#[derive(Deserialize)]
struct Row {
    timestamp: String,
    message: String,
}
#[derive(Deserialize)]
struct Record {
    msg: Log,
    level: Option<u64>,
    error: Option<String>,
    err: Option<Detail>,
    status: Option<u16>,
    code: Option<String>,
    param: Option<String>,
    reason: Option<accounts::Failure>,
}
#[derive(Deserialize)]
struct Detail {
    message: Option<String>,
}
#[derive(serde::Serialize)]
struct Diagnostic<'a> {
    time: &'a str,
    msg: String,
    level: u64,
    error: Option<String>,
}
fn diagnostic(row: &Row) -> Option<Diagnostic<'_>> {
    let time = &row.timestamp;
    if row.message == "==> Build successful" {
        return Some(Diagnostic {
            time,
            msg: row.message.clone(),
            level: 30,
            error: None,
        });
    }
    let record: Record = serde_json::from_str(&row.message).ok()?;
    let (level, msg) = record.msg.fields();
    if record.msg == Log::AccountSetupFailed {
        return Some(Diagnostic {
            time,
            msg: msg.into(),
            level: 40,
            error: Some(record.reason?.message().into()),
        });
    }
    let error = record
        .error
        .as_deref()
        .or_else(|| record.err.as_ref()?.message.as_deref())
        .unwrap_or_default();
    let reason = match error {
        _ if record.msg == Log::ModelRequestRejected => {
            let code = record
                .code
                .as_deref()
                .filter(|c| {
                    !c.is_empty()
                        && c.len() <= 64
                        && c.bytes()
                            .all(|b| b.is_ascii_lowercase() || b == b'_' || b.is_ascii_digit())
                })
                .unwrap_or("unknown");
            if code == "unsupported_parameter" {
                let param = record
                    .param
                    .as_deref()
                    .and_then(model::parameter)
                    .unwrap_or("unknown");
                Some(format!("unsupported_parameter {param}"))
            } else if let Some(status) = record.status {
                Some(format!("status {status} {code}"))
            } else {
                Some(code.to_owned())
            }
        }
        "" => None,
        "Missing Access"
        | "Discord rate limited"
        | "Discord indexing"
        | "invalid history filters"
        | "monthly model limit reached"
        | "monthly automation limit reached"
        | "invalid tool arguments"
        | "action outcome unknown, check before retrying"
        | "database error"
        | "invalid response"
        | "invalid JSON"
        | "connection failed"
        | "Gemini generation failed"
        | "missing final answer"
        | "empty final answer"
        | "unroutable terminal event"
        | "lost Discord lease" => Some(error.to_owned()),
        _ if error.contains("EMAXCONNSESSION") => Some("EMAXCONNSESSION".into()),
        _ if error.contains("timed out") => Some("timed out".into()),
        _ => error
            .split_whitespace()
            .filter_map(|part| part.parse::<u16>().ok())
            .find(|code| (400..600).contains(code))
            .map(|code| format!("status {code}")),
    };
    Some(Diagnostic {
        time,
        msg: msg.into(),
        level: record.level.unwrap_or(level.into()),
        error: reason,
    })
}

fn time(arg: Option<&str>, default: DateTime<Utc>) -> Result<DateTime<Utc>> {
    match arg {
        None | Some("") => Ok(default),
        Some(t) => Ok(t.parse()?),
    }
}
fn format_line(row: &Diagnostic) -> String {
    let level = match row.level {
        10 => "TRACE",
        20 => "DEBUG",
        40 => "WARN",
        50 => "ERROR",
        60 => "FATAL",
        _ => "INFO",
    };
    let mut line = format!("{} {level} {}", row.time, row.msg);
    if let Some(error) = row.error.as_deref() {
        line.push_str(" — ");
        line.push_str(error)
    }
    line
}

impl Bot {
    async fn render_data<T: serde::de::DeserializeOwned>(
        &self,
        kind: LogKind,
        params: &[(&str, &str)],
    ) -> Result<T> {
        let (base, key) = if self.test {
            (
                format!("{}/render/v1", required("FAKECORD_URL")?),
                "fakecord".to_owned(),
            )
        } else {
            (
                "https://api.render.com/v1".into(),
                required("RENDER_API_KEY")?,
            )
        };
        let events = kind == LogKind::Events;
        let path = if events {
            format!("services/{WORKER}/events")
        } else {
            "logs".to_owned()
        };
        let mut req = self
            .http
            .get(format!("{base}/{path}"))
            .bearer_auth(key)
            .timeout(Duration::from_secs(20))
            .query(params);
        if !events {
            req = req.query(&[
                ("ownerId", OWNER),
                (
                    "resource",
                    if kind == LogKind::Accounts {
                        ACCOUNTS
                    } else {
                        WORKER
                    },
                ),
            ])
        }
        Ok(req
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|e| e.without_url())?
            .json()
            .await?)
    }

    pub async fn logs(&self) -> Result<Value> {
        let body: LogPage = self.render_data(LogKind::Logs, &[("limit", "100")]).await?;
        Ok(json!(
            body.logs.iter().filter_map(diagnostic).collect::<Vec<_>>()
        ))
    }

    pub async fn read_logs(&self, args: &Logs) -> Result<Value> {
        if required("RENDER_API_KEY").is_err() {
            return Ok(json!(
                "can't read prod logs: RENDER_API_KEY isn't set on samebot's gateway"
            ));
        }
        let events = args.kind == LogKind::Events;
        let limit = args
            .limit
            .unwrap_or(if events { 20 } else { 100 })
            .clamp(1, 100)
            .to_string();
        if events {
            #[derive(Deserialize)]
            struct Entry {
                event: Event,
            }
            #[derive(Deserialize)]
            struct Event {
                timestamp: String,
                r#type: String,
                details: Option<Details>,
            }
            #[derive(Deserialize)]
            struct Details {
                status: Option<Value>,
            }
            let data: Vec<Entry> = self
                .render_data(LogKind::Events, &[("limit", &limit)])
                .await?;
            let lines = data
                .into_iter()
                .rev()
                .map(|entry| {
                    let e = entry.event;
                    let status = match e.details.and_then(|d| d.status) {
                        Some(Value::String(s)) => s,
                        Some(Value::Number(n)) => n.to_string(),
                        _ => String::new(),
                    };
                    format!("{} {} {}", e.timestamp, e.r#type, status)
                        .trim_end()
                        .to_owned()
                })
                .collect::<Vec<_>>();
            return Ok(if lines.is_empty() {
                json!("no events")
            } else {
                json!(format!(
                    "recent deploys, crashes and restarts, oldest first:\n{}",
                    lines.join("\n")
                ))
            });
        }
        let minutes = args.minutes.unwrap_or(60).clamp(1, 7 * 24 * 60);
        let window = time(args.end.as_deref(), Utc::now()).and_then(|end| {
            let default = end
                .checked_sub_signed(TimeDelta::minutes(minutes.into()))
                .context("invalid date")?;
            Ok((time(args.start.as_deref(), default)?, end))
        });
        let Ok((start, end)) = window else {
            return Ok(json!("start and end must be ISO 8601 times"));
        };
        if start >= end {
            return Ok(json!("start must be earlier than end"));
        }
        let (start, end) = (start.to_rfc3339(), end.to_rfc3339());
        let mut params = vec![
            ("direction", "backward"),
            ("limit", limit.as_str()),
            ("startTime", &start),
            ("endTime", &end),
        ];
        if args.level == Level::Warn {
            params.push(("level", "warn"))
        }
        if matches!(args.level, Level::Warn | Level::Error) {
            params.push(("level", "error"))
        }
        let query = args.query.as_deref().unwrap_or("");
        // Match only public fields. Render text search would expose matches in private fields.
        let data: LogPage = self.render_data(args.kind, &params).await?;
        let query = query.to_lowercase();
        let mut lines = data
            .logs
            .iter()
            .filter_map(diagnostic)
            .map(|r| format_line(&r))
            .filter(|l| l.to_lowercase().contains(&query))
            .collect::<Vec<_>>();
        if lines.is_empty() {
            return Ok(json!(format!(
                "no matching log lines between {start} and {end}"
            )));
        }
        lines.sort();
        let more = if data.has_more {
            " (more before these; narrow the window)"
        } else {
            ""
        };
        Ok(json!(format!(
            "{} log lines, oldest first, {start} to {end}{more}:\n{}",
            lines.len(),
            lines.join("\n")
        )))
    }
}

#[test]
fn excludes_private_data_and_arbitrary_errors() {
    let row = |msg: &str, err: &str| {
        Row::deserialize(json!({"timestamp":"t","message":json!({"msg":msg,"level":50,"error":err,"channel":"hidden","content":"private"}).to_string()})).unwrap()
    };
    assert!(diagnostic(&row("private message", "")).is_none());
    assert!(
        diagnostic(&row("media generation failed", "private"))
            .unwrap()
            .error
            .is_none()
    );
    assert_eq!(
        diagnostic(&row("event failed", "monthly automation limit reached"))
            .unwrap()
            .error
            .as_deref(),
        Some("monthly automation limit reached")
    );
    let source = row(
        "event failed",
        "bad request https://example.org/?token=secret",
    );
    let entry = diagnostic(&source).unwrap();
    assert_eq!(format_line(&entry), "t ERROR event failed");
    let rejected = |code: &str, param: Option<&str>, status: Option<u16>| {
        Row::deserialize(json!({"timestamp":"t","message":json!({"msg":"model request rejected","level":40,"code":code,"param":param,"status":status,"message":"private"}).to_string()})).unwrap()
    };
    assert_eq!(
        format_line(
            &diagnostic(&rejected(
                "unsupported_parameter",
                Some("tools[0].type"),
                None
            ))
            .unwrap()
        ),
        "t WARN model request rejected — unsupported_parameter tools[0].type"
    );
    assert_eq!(
        format_line(
            &diagnostic(&rejected(
                "unsupported_parameter",
                Some("input.secret"),
                None
            ))
            .unwrap()
        ),
        "t WARN model request rejected — unsupported_parameter unknown"
    );
    assert_eq!(
        format_line(&diagnostic(&rejected("insufficient_quota", None, Some(429))).unwrap()),
        "t WARN model request rejected — status 429 insufficient_quota"
    );
    assert_eq!(
        format_line(&diagnostic(&rejected("private prose", None, None)).unwrap()),
        "t WARN model request rejected — unknown"
    );
    assert_eq!(
        format_line(&diagnostic(&row("job failed", "Missing Access")).unwrap()),
        "t ERROR job failed — Missing Access"
    );
}

#[test]
fn formats_pino_without_hostname_stack_or_channel() {
    let row = Row::deserialize(json!({
        "timestamp":"2026-12-09T10:00:00Z",
        "message":json!({
            "level":50,"time":1,"pid":2,"hostname":"x","channelId":"3",
            "msg":"Failed to send message","other":"unknown sensitive field",
            "err":{"message":"Missing Access","stack":"Error: Missing Access\n    at send (/app/src/discord/messenger.ts:40:5)"}
        }).to_string(),
    })).unwrap();
    let clean = diagnostic(&row).unwrap();
    assert_eq!(
        format_line(&clean),
        "2026-12-09T10:00:00Z ERROR Failed to send message — Missing Access"
    );
    assert_eq!(
        json!(clean),
        json!({"time":"2026-12-09T10:00:00Z","level":50,"msg":"Failed to send message","error":"Missing Access"})
    );
}

#[test]
fn recognizes_the_build_marker_without_exposing_raw_build_logs() {
    let row = |message: &str| {
        Row::deserialize(
            json!({"timestamp":"t","message":message,"labels":[{"name":"level","value":"info"}]}),
        )
        .unwrap()
    };
    assert_eq!(
        format_line(&diagnostic(&row("==> Build successful")).unwrap()),
        "t INFO ==> Build successful"
    );
    assert!(diagnostic(&row("==> Build successful with token=fixture")).is_none());
    assert!(diagnostic(&row("raw build error with credential")).is_none());
}
