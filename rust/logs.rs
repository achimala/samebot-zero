//! Read-only worker diagnostics. Neither a chat completion nor a hosted job gets
//! credentials, raw exception text, private Discord identifiers or message bodies.
use super::*;
use chrono::{DateTime, TimeDelta, Utc};

const WORKER: &str = "srv-d4gk1v95pdvs738l9160";
const ACCOUNTS: &str = "srv-dceaht59el5s73a2crb0";
const OWNER: &str = "tea-d4gjus95pdvs738l6vv0";

use contract::{Level, LogKind, Logs};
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
    msg: String,
    level: Option<u64>,
    error: Option<String>,
    err: Option<Detail>,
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
    let msg = record.msg.as_str();
    if msg == "account setup failed" {
        return Some(Diagnostic {
            time,
            msg: record.msg,
            level: 40,
            error: Some(record.reason?.message().into()),
        });
    }
    // Unknown messages can contain private chat or credentials.
    if !matches!(
        msg,
        "Connected to Discord"
            | "==> Build successful"
            | "Failed to send message"
            | "emoji guild registration failed"
            | "event ingest failed"
            | "event failed"
            | "gateway error"
            | "queue stopped"
            | "backfill failed"
            | "scrapbook detection failed"
            | "special response failed"
            | "tool failed"
            | "scrapbook illustration unavailable"
            | "reference lookup failed"
            | "image history failed"
            | "schedule failed"
            | "decision failed"
            | "follow-up decision"
            | "could not react"
            | "socket reset"
            | "lost socket, replaying full request over HTTP"
            | "model usage"
            | "model request rejected"
            | "poll failed"
            | "job failed"
            | "job queue unavailable"
            | "PR description update failed"
            | "could not read pending deployments"
            | "could not announce deployment"
            | "Emoji came back without transparency"
    ) {
        return None;
    }
    let error = record
        .error
        .as_deref()
        .or_else(|| record.err.as_ref()?.message.as_deref())
        .unwrap_or_default();
    let reason = match error {
        _ if msg == "model request rejected"
            && record.code.as_deref() == Some("unsupported_parameter") =>
        {
            let param = record
                .param
                .as_deref()
                .and_then(model::parameter)
                .unwrap_or("unknown");
            Some(format!("unsupported_parameter {param}"))
        }
        "" => None,
        "Missing Access"
        | "Discord rate limited"
        | "monthly model limit reached"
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
        msg: record.msg,
        level: record.level.unwrap_or(30),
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
                status: Option<String>,
            }
            let data: Vec<Entry> = self
                .render_data(LogKind::Events, &[("limit", &limit)])
                .await?;
            let lines = data
                .into_iter()
                .rev()
                .map(|entry| {
                    let e = entry.event;
                    format!(
                        "{} {} {}",
                        e.timestamp,
                        e.r#type,
                        e.details.and_then(|d| d.status).unwrap_or_default()
                    )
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
    let source = row(
        "event failed",
        "bad request https://example.org/?token=secret",
    );
    let entry = diagnostic(&source).unwrap();
    assert_eq!(format_line(&entry), "t ERROR event failed");
    let rejected = |param: &str| {
        Row::deserialize(json!({"timestamp":"t","message":json!({"msg":"model request rejected","level":40,"code":"unsupported_parameter","param":param,"message":"private"}).to_string()})).unwrap()
    };
    assert_eq!(
        format_line(&diagnostic(&rejected("tools[0].type")).unwrap()),
        "t WARN model request rejected — unsupported_parameter tools[0].type"
    );
    assert_eq!(
        format_line(&diagnostic(&rejected("input.secret")).unwrap()),
        "t WARN model request rejected — unsupported_parameter unknown"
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
