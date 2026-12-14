//! Read-only worker diagnostics. Neither a chat completion nor a hosted job gets
//! credentials, raw exception text, private Discord identifiers or message bodies.
use super::*;
use chrono::{DateTime, TimeDelta, Utc};

const WORKER: &str = "srv-d4gk1v95pdvs738l9160";
const ACCOUNTS: &str = "srv-dceaht59el5s73a2crb0";
const OWNER: &str = "tea-d4gjus95pdvs738l6vv0";

pub fn tool() -> Value {
    json!({"type":"function","name":"read_logs","strict":true,
        "description":"Read samebot's prod logs from Render (newest window first, returned oldest first), or with kind 'events' its recent deploys, crashes and restarts. Use kind accounts for Claude setup failures. Only filtered diagnostics are visible.",
        "parameters":{"type":"object","additionalProperties":false,
            "required":["kind","minutes","start","end","level","query","limit"],
            "properties":{
                "kind":{"type":"string","enum":["logs","events","accounts"]},
                "minutes":{"type":["integer","null"],"description":"How far back from end (or now) to look. Default 60."},
                "start":{"type":["string","null"],"description":"ISO 8601 start of the window, instead of minutes."},
                "end":{"type":["string","null"],"description":"ISO 8601 end of the window. Default now."},
                "level":{"type":"string","enum":["all","warn","error"],"description":"warn means warnings and errors."},
                "query":{"type":["string","null"],"description":"Only lines containing this text."},
                "limit":{"type":["integer","null"],"description":"At most this many lines (max 100)."}
            }
        }
    })
}

// These are literal event names emitted by the application. Other log sources
// (including old releases, build scripts and arbitrary upstream errors) may
// contain user data. Never pass them through, even under an innocuous key.
fn diagnostic(row: &Value) -> Option<Value> {
    let record: Value = match s(row, "message") {
        "==> Build successful" => json!({"msg":"==> Build successful"}),
        raw => serde_json::from_str(raw).ok()?,
    };
    let msg = s(&record, "msg");
    if msg == "account setup failed" {
        let failure: accounts::Failure = serde_json::from_value(record["reason"].clone()).ok()?;
        return Some(
            json!({"time":row["timestamp"],"msg":msg,"level":40,"error":failure.message()}),
        );
    }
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
    let error = record["error"]
        .as_str()
        .unwrap_or_else(|| s(&record["err"], "message"));
    let reason = match error {
        _ if msg == "model request rejected" && record["code"] == "unsupported_parameter" => {
            let param = model::parameter(s(&record, "param")).unwrap_or("unknown");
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
    Some(
        json!({"time":row["timestamp"],"msg":msg,"level":record["level"].as_u64().unwrap_or(30),"error":reason}),
    )
}

fn time(arg: &Value, default: DateTime<Utc>) -> Result<DateTime<Utc>> {
    match arg.as_str() {
        None | Some("") => Ok(default),
        Some(t) => Ok(t.parse()?),
    }
}
fn format_line(row: &Value) -> String {
    let level = match row["level"].as_u64() {
        Some(10) => "TRACE",
        Some(20) => "DEBUG",
        Some(40) => "WARN",
        Some(50) => "ERROR",
        Some(60) => "FATAL",
        _ => "INFO",
    };
    let mut line = format!("{} {level} {}", s(row, "time"), s(row, "msg"));
    if let Some(error) = row["error"].as_str() {
        line.push_str(" — ");
        line.push_str(error)
    }
    line
}

impl Bot {
    async fn render_data(&self, kind: &str, params: &[(&str, &str)]) -> Result<Value> {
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
        let events = kind == "events";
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
                    if kind == "accounts" { ACCOUNTS } else { WORKER },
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
        let body = self.render_data("logs", &[("limit", "100")]).await?;
        Ok(Value::Array(
            body["logs"]
                .as_array()
                .context("invalid Render response")?
                .iter()
                .filter_map(diagnostic)
                .collect(),
        ))
    }

    pub async fn read_logs(&self, args: &Value) -> Result<Value> {
        if required("RENDER_API_KEY").is_err() {
            return Ok(json!(
                "can't read prod logs: RENDER_API_KEY isn't set on samebot's gateway"
            ));
        }
        let events = args["kind"] == "events";
        let limit = args["limit"]
            .as_i64()
            .unwrap_or(if events { 20 } else { 100 })
            .clamp(1, 100)
            .to_string();
        if events {
            let data = self.render_data("events", &[("limit", &limit)]).await?;
            let lines = data
                .as_array()
                .context("invalid Render response")?
                .iter()
                .rev()
                .map(|entry| {
                    let event = &entry["event"];
                    let status = s(&event["details"], "status");
                    format!("{} {} {}", s(event, "timestamp"), s(event, "type"), status)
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
        let minutes = args["minutes"].as_i64().unwrap_or(60).clamp(1, 7 * 24 * 60);
        let window = time(&args["end"], Utc::now()).and_then(|end| {
            let default = end
                .checked_sub_signed(TimeDelta::minutes(minutes))
                .context("invalid date")?;
            Ok((time(&args["start"], default)?, end))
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
        if args["level"] == "warn" {
            params.push(("level", "warn"))
        }
        if matches!(s(args, "level"), "warn" | "error") {
            params.push(("level", "error"))
        }
        let query = s(args, "query");
        // Match only public fields. Render text search would expose matches in private fields.
        let data = self.render_data(s(args, "kind"), &params).await?;
        let query = query.to_lowercase();
        let mut lines = data["logs"]
            .as_array()
            .context("invalid Render log response")?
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
        let more = if data["hasMore"] == true {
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
    let row = |msg: &str, err: &str| json!({"timestamp":"t","message":json!({"msg":msg,"level":50,"error":err,"channel":"hidden","content":"private"}).to_string()});
    assert!(diagnostic(&row("private message", "")).is_none());
    let entry = diagnostic(&row(
        "event failed",
        "bad request https://example.org/?token=secret",
    ))
    .unwrap();
    assert_eq!(format_line(&entry), "t ERROR event failed");
    let rejected = |param: &str| json!({"timestamp":"t","message":json!({"msg":"model request rejected","level":40,"code":"unsupported_parameter","param":param,"message":"private"}).to_string()});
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
    let row = json!({
        "timestamp":"2026-12-09T10:00:00Z",
        "message":json!({
            "level":50,"time":1,"pid":2,"hostname":"x","channelId":"3",
            "msg":"Failed to send message","other":"unknown sensitive field",
            "err":{"message":"Missing Access","stack":"Error: Missing Access\n    at send (/app/src/discord/messenger.ts:40:5)"}
        }).to_string(),
    });
    let clean = diagnostic(&row).unwrap();
    assert_eq!(
        format_line(&clean),
        "2026-12-09T10:00:00Z ERROR Failed to send message — Missing Access"
    );
    assert_eq!(
        clean,
        json!({"time":"2026-12-09T10:00:00Z","level":50,"msg":"Failed to send message","error":"Missing Access"})
    );
}

#[test]
fn recognizes_the_build_marker_without_exposing_raw_build_logs() {
    let row = |message: &str| json!({"timestamp":"t","message":message,"labels":[{"name":"level","value":"info"}]});
    assert_eq!(
        format_line(&diagnostic(&row("==> Build successful")).unwrap()),
        "t INFO ==> Build successful"
    );
    assert!(diagnostic(&row("==> Build successful with token=fixture")).is_none());
    assert!(diagnostic(&row("raw build error with credential")).is_none());
}
