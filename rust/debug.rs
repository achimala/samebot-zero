//! Ephemeral `/debug` diagnostic bundle: redacted logs, runtime status,
//! and the invoking channel's recent context packaged as a `.zip` attachment.
use super::*;
use contract::{Level, LogKind, Logs};
use flate2::{Compression, Crc, write::DeflateEncoder};
use std::io::Write;

const MAX_ZIP_BYTES: usize = 7_500_000;

#[derive(serde::Serialize)]
struct EventCount {
    kind: String,
    state: String,
    count: i64,
}

#[derive(serde::Serialize)]
struct JobSummary {
    id: String,
    status: String,
    pr: Option<i32>,
    environment: Option<String>,
    background_model: Option<String>,
    scheduled: bool,
    created: String,
    updated: String,
}

#[derive(serde::Serialize)]
struct UsageSummary {
    model: String,
    calls: i64,
    usd: f64,
}

#[derive(serde::Serialize)]
struct SyncSummary {
    scanned: i64,
    excluded: i64,
    completed: Option<String>,
    last_page: Option<String>,
}

#[derive(serde::Serialize)]
struct DbStatus {
    queued_events: i64,
    running_events: i64,
    failed_events_24h: i64,
    events_24h: Vec<EventCount>,
    recent_jobs: Vec<JobSummary>,
    active_schedules: i64,
    usage_24h: Vec<UsageSummary>,
    history_sync: Option<SyncSummary>,
}

impl Bot {
    async fn debug_db_status(&self, ch: &str) -> Result<DbStatus> {
        let queue = sqlx::query!(
            r#"select
                count(*) filter (where state = 'queued') as "queued!",
                count(*) filter (where state = 'running') as "running!"
               from samebot.events
               where state in ('queued', 'running')"#
        )
        .fetch_one(&self.db);

        let events = sqlx::query!(
            r#"select kind, state, count(*) as "count!"
               from samebot.events
               where updated >= now() - interval '24 hours'
               group by kind, state
               order by kind, state"#
        )
        .fetch_all(&self.db);

        let jobs = sqlx::query!(
            r#"select id, status, pr, environment, background_model, scheduled,
                created::text as "created!", updated::text as "updated!"
               from samebot.jobs
               order by updated desc
               limit 20"#
        )
        .fetch_all(&self.db);

        let schedules = sqlx::query_scalar!(
            r#"select count(*) as "count!"
               from samebot.schedules
               where not cancelled and due is not null"#
        )
        .fetch_one(&self.db);

        let usage = sqlx::query!(
            r#"select model, count(*) as "calls!", coalesce(sum(usd), 0) as "usd!"
               from samebot.usage
               where created >= now() - interval '24 hours'
               group by model
               order by 3 desc, model"#
        )
        .fetch_all(&self.db);

        let sync = sqlx::query!(
            r#"select scanned, excluded, completed::text as "completed?", last_page::text as "last_page?"
               from samebot.history_sync
               where channel = $1"#,
            ch
        )
        .fetch_optional(&self.db);

        let (queue, events, jobs, active_schedules, usage, sync) =
            tokio::try_join!(queue, events, jobs, schedules, usage, sync)?;

        let events_24h: Vec<EventCount> = events
            .into_iter()
            .map(|r| EventCount {
                kind: r.kind,
                state: r.state,
                count: r.count,
            })
            .collect();
        let failed_events_24h = events_24h
            .iter()
            .filter(|e| e.state == "failed")
            .map(|e| e.count)
            .sum();

        Ok(DbStatus {
            queued_events: queue.queued,
            running_events: queue.running,
            failed_events_24h,
            events_24h,
            recent_jobs: jobs
                .into_iter()
                .map(|r| JobSummary {
                    id: r.id,
                    status: r.status,
                    pr: r.pr,
                    environment: r.environment,
                    background_model: r.background_model,
                    scheduled: r.scheduled,
                    created: r.created,
                    updated: r.updated,
                })
                .collect(),
            active_schedules,
            usage_24h: usage
                .into_iter()
                .map(|r| UsageSummary {
                    model: r.model,
                    calls: r.calls,
                    usd: r.usd,
                })
                .collect(),
            history_sync: sync.map(|r| SyncSummary {
                scanned: r.scanned,
                excluded: r.excluded,
                completed: r.completed,
                last_page: r.last_page,
            }),
        })
    }

    async fn read_logs_text(
        &self,
        kind: LogKind,
        level: Level,
        minutes: Option<i32>,
        limit: i32,
    ) -> String {
        let args = Logs {
            kind,
            level,
            minutes,
            start: None,
            end: None,
            query: None,
            limit: Some(limit),
        };
        match self.read_logs(&args).await {
            Ok(Value::String(text)) => text,
            Ok(other) => other.to_string(),
            Err(e) => format!("unavailable: {}", reason(&e)),
        }
    }

    pub async fn debug_bundle(&self, ch: &str, v: &wire::Interaction) -> Result<()> {
        let now = self.clock().to_rfc3339();
        let (
            context_res,
            emojis_res,
            worker_logs,
            accounts_logs,
            render_events,
            spending_res,
            db_res,
        ) = tokio::join!(
            self.recent_context(ch, false),
            self.emoji_names(),
            self.read_logs_text(LogKind::Logs, Level::Warn, Some(60), 100),
            self.read_logs_text(LogKind::Accounts, Level::All, Some(60), 100),
            self.read_logs_text(LogKind::Events, Level::All, None, 20),
            self.spending(),
            self.debug_db_status(ch),
        );
        let live_logs = logs::recent_lines();

        let monthly_limit = env_or("MONTHLY_USD", "180").parse::<f64>().ok();
        let auto_limit = automation::monthly_pool().ok();
        let budget_json = match (&spending_res, monthly_limit, auto_limit) {
            (Ok((spent, automatic)), Some(limit), Some(auto_cap)) => json!({
                "monthly_usd": limit,
                "spent_usd": spent,
                "remaining_usd": (limit - spent).max(0.0),
                "exhausted": *spent >= limit,
                "automation_monthly_usd": auto_cap,
                "automation_spent_usd": automatic,
                "automation_remaining_usd": (auto_cap - automatic).max(0.0),
            }),
            (Err(e), _, _) => json!({"error": reason(e)}),
            _ => json!({"error": "invalid budget configuration"}),
        };

        let db_json = match &db_res {
            Ok(status) => serde_json::to_value(status)?,
            Err(e) => json!({"error": reason(e)}),
        };

        let status_json = serde_json::to_string_pretty(&json!({
            "generated_at": now,
            "models": {
                "chat": self.model.chat.id(),
                "background": self.model.background.id(),
                "reader": self.model.reader.id(),
            },
            "budget": budget_json,
            "archive_enabled": self.archived(ch),
            "render_logs_configured": required("RENDER_API_KEY").is_ok(),
            "db": db_json,
        }))?;

        let (context_count, context_txt) = match context_res {
            Ok((0, _)) => (0, "no context yet\n".to_owned()),
            Ok((count, text)) => (
                count,
                format!("=== CONTEXT ({count} messages) ===\n{text}\n"),
            ),
            Err(e) => (0, format!("unavailable: {}\n", reason(&e))),
        };

        let (emoji_count, emojis_txt) = match emojis_res {
            Ok(names) if names.is_empty() => (0, "(none)\n".to_owned()),
            Ok(names) => (names.len(), format!("{}\n", names.join("\n"))),
            Err(e) => (0, format!("unavailable: {}\n", reason(&e))),
        };

        let readme = format!(
            "Samebot debug bundle (generated {now})\n\
             \n\
             Files:\n\
             - status.json: model config, monthly budget, queue/event counts, recent jobs, 24h usage, and channel archive sync.\n\
             - logs-live.txt: in-memory redacted log ring buffer from the running worker process (last 200 lines).\n\
             - logs-worker.txt: redacted Render worker warnings and errors (last 60 minutes, up to 100 lines).\n\
             - logs-accounts.txt: redacted Render accounts service logs (last 60 minutes, up to 100 lines).\n\
             - events-render.txt: recent Render deploys, crashes, and restarts.\n\
             - context.txt: up to 50 recent live messages from the invoking channel.\n\
             - emojis.txt: server custom emoji names.\n"
        );

        let entries: Vec<(&str, Vec<u8>)> = vec![
            ("README.txt", readme.into_bytes()),
            ("status.json", format!("{status_json}\n").into_bytes()),
            ("logs-live.txt", format!("{live_logs}\n").into_bytes()),
            ("logs-worker.txt", format!("{worker_logs}\n").into_bytes()),
            (
                "logs-accounts.txt",
                format!("{accounts_logs}\n").into_bytes(),
            ),
            (
                "events-render.txt",
                format!("{render_events}\n").into_bytes(),
            ),
            ("context.txt", context_txt.into_bytes()),
            ("emojis.txt", emojis_txt.into_bytes()),
        ];
        let borrowed: Vec<(&str, &[u8])> =
            entries.iter().map(|(n, b)| (*n, b.as_slice())).collect();
        let archive = zip_entries(&borrowed)?;
        ensure!(
            archive.len() <= MAX_ZIP_BYTES,
            "debug archive exceeds Discord limit"
        );

        let budget_line = match (&spending_res, monthly_limit, auto_limit) {
            (Ok((spent, automatic)), Some(limit), Some(auto_cap)) => format!(
                "${spent:.2} / ${limit:.2} (${:.2} remaining; automations ${automatic:.2} / ${auto_cap:.2})",
                (limit - spent).max(0.0)
            ),
            _ => "unavailable".into(),
        };
        let queue_line = match &db_res {
            Ok(db) => format!(
                "{} queued, {} running | Failed events (24h): {}",
                db.queued_events, db.running_events, db.failed_events_24h
            ),
            Err(_) => "unavailable".into(),
        };
        let caption = format!(
            "Debug bundle attached (`samebot-debug.zip`).\n\
             - Budget: {budget_line}\n\
             - Models: chat={}, background={}, reader={}\n\
             - Queue: {queue_line}\n\
             - Context: {context_count} messages | Emojis: {emoji_count}",
            self.model.chat.id(),
            self.model.background.id(),
            self.model.reader.id(),
        );

        self.discord
            .send_file(
                discord::Upload::Reply(v),
                "samebot-debug.zip",
                archive,
                &caption,
                "",
                json!([]),
            )
            .await?;
        Ok(())
    }
}

/// Build a standard PKZIP archive using raw Deflate compression and IEEE CRC-32.
pub(crate) fn zip_entries(entries: &[(&str, &[u8])]) -> Result<Vec<u8>> {
    ensure!(entries.len() <= u16::MAX as usize, "too many zip entries");
    let mut out = Vec::new();
    let mut central = Vec::new();

    for &(name, data) in entries {
        let name_bytes = name.as_bytes();
        ensure!(name_bytes.len() <= u16::MAX as usize, "zip name too long");

        let mut crc = Crc::new();
        crc.update(data);
        let checksum = crc.sum();

        let mut encoder = DeflateEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(data)?;
        let compressed = encoder.finish()?;

        let offset = u32::try_from(out.len()).context("zip archive too large")?;
        let comp_len = u32::try_from(compressed.len()).context("zip entry too large")?;
        let raw_len = u32::try_from(data.len()).context("zip entry too large")?;
        let name_len = name_bytes.len() as u16;

        // Local file header
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes()); // version needed (2.0)
        out.extend_from_slice(&0x0800u16.to_le_bytes()); // UTF-8 filename flag
        out.extend_from_slice(&8u16.to_le_bytes()); // deflate
        out.extend_from_slice(&0u16.to_le_bytes()); // mod time
        out.extend_from_slice(&0u16.to_le_bytes()); // mod date
        out.extend_from_slice(&checksum.to_le_bytes());
        out.extend_from_slice(&comp_len.to_le_bytes());
        out.extend_from_slice(&raw_len.to_le_bytes());
        out.extend_from_slice(&name_len.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // extra len
        out.extend_from_slice(name_bytes);
        out.extend_from_slice(&compressed);

        // Central directory header
        central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes()); // version made by
        central.extend_from_slice(&20u16.to_le_bytes()); // version needed
        central.extend_from_slice(&0x0800u16.to_le_bytes()); // UTF-8 flag
        central.extend_from_slice(&8u16.to_le_bytes()); // deflate
        central.extend_from_slice(&0u16.to_le_bytes()); // mod time
        central.extend_from_slice(&0u16.to_le_bytes()); // mod date
        central.extend_from_slice(&checksum.to_le_bytes());
        central.extend_from_slice(&comp_len.to_le_bytes());
        central.extend_from_slice(&raw_len.to_le_bytes());
        central.extend_from_slice(&name_len.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes()); // extra len
        central.extend_from_slice(&0u16.to_le_bytes()); // comment len
        central.extend_from_slice(&0u16.to_le_bytes()); // disk start
        central.extend_from_slice(&0u16.to_le_bytes()); // internal attrs
        central.extend_from_slice(&0u32.to_le_bytes()); // external attrs
        central.extend_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(name_bytes);
    }

    let cd_offset = u32::try_from(out.len()).context("zip archive too large")?;
    let cd_size = u32::try_from(central.len()).context("zip central directory too large")?;
    let count = entries.len() as u16;
    out.extend_from_slice(&central);

    // End of central directory record
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // disk number
    out.extend_from_slice(&0u16.to_le_bytes()); // cd start disk
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // comment len

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::DeflateDecoder;
    use std::io::Read;

    #[test]
    fn zip_roundtrips_multiple_entries_with_valid_crc_and_headers() {
        let input = [
            ("README.txt", b"hello samebot\n".as_slice()),
            ("nested/data.json", br#"{"ok":true}"#.as_slice()),
            ("empty.txt", b"".as_slice()),
        ];
        let bytes = zip_entries(&input).unwrap();

        // Verify End of Central Directory signature and entry count.
        let eocd = bytes.len() - 22;
        assert_eq!(&bytes[eocd..eocd + 4], &0x0605_4b50u32.to_le_bytes());
        assert_eq!(u16::from_le_bytes([bytes[eocd + 10], bytes[eocd + 11]]), 3);

        // Parse local file headers sequentially and decompress every entry.
        let mut cursor = 0;
        for (expected_name, expected_data) in input {
            assert_eq!(&bytes[cursor..cursor + 4], &0x0403_4b50u32.to_le_bytes());
            let crc = u32::from_le_bytes(bytes[cursor + 14..cursor + 18].try_into().unwrap());
            let comp_len =
                u32::from_le_bytes(bytes[cursor + 18..cursor + 22].try_into().unwrap()) as usize;
            let raw_len =
                u32::from_le_bytes(bytes[cursor + 22..cursor + 26].try_into().unwrap()) as usize;
            let name_len = u16::from_le_bytes([bytes[cursor + 26], bytes[cursor + 27]]) as usize;
            let name_start = cursor + 30;
            let name = std::str::from_utf8(&bytes[name_start..name_start + name_len]).unwrap();
            assert_eq!(name, expected_name);
            let data_start = name_start + name_len;
            let mut decoded = Vec::new();
            DeflateDecoder::new(&bytes[data_start..data_start + comp_len])
                .read_to_end(&mut decoded)
                .unwrap();
            assert_eq!(decoded.as_slice(), expected_data);
            assert_eq!(raw_len, expected_data.len());
            let mut check = Crc::new();
            check.update(&decoded);
            assert_eq!(crc, check.sum());
            cursor = data_start + comp_len;
        }
    }
}
