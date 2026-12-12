//! All recall is scoped to the conversation. Never infer DM visibility from a display name.
use super::*;
use sqlx::Row;

// Keep the stored key of a legacy /path note. Its leading slash is optional
// when reading or writing. The cutoff protects concurrent foreground edits.
const SAVE_NOTE: &str = "insert into samebot.notes(channel,name,body,source,embedding)
    values ($1, coalesce((select name from samebot.notes where channel=$1 and ltrim(name,'/')=$2
        order by updated desc,name limit 1),$2),$3,$4,$5::text::vector)
    on conflict(channel,name) do update set body=excluded.body,source=excluded.source,
      embedding=excluded.embedding,updated=now()
    where $6::text is null or samebot.notes.updated <= $6::text::timestamptz";

impl Bot {
    async fn vector(&self, text: &str) -> Result<String> {
        if self.test {
            return Ok(format!("[1{}]", ",0".repeat(511)));
        }
        let response = self
            .model
            .post("embeddings")
            .timeout(Duration::from_secs(4))
            .json(
                &json!({"model":"text-embedding-3-small","dimensions":512,"input":clip(text,3000)}),
            )
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        Ok(response["data"][0]["embedding"].to_string())
    }
    pub async fn remember(&self, ch: &str, name: &str, text: &str, source: &str) -> Result<()> {
        let name = name.trim().trim_start_matches('/');
        ensure!(valid(name, text), "invalid or oversized note");
        let vector = self.vector(text).await.ok();
        sqlx::query(SAVE_NOTE)
            .bind(ch)
            .bind(name)
            .bind(text)
            .bind(source)
            .bind(vector)
            .bind(None::<String>)
            .execute(&self.db)
            .await?;
        Ok(())
    }

    pub async fn recall(&self, ch: &str, q: &str) -> Result<String> {
        let q = q.trim().trim_start_matches('/');
        if let Some(body) = sqlx::query_scalar::<_, String>(
            "select body from samebot.notes where channel=$1 and ltrim(name,'/')=$2 order by updated desc,name limit 1",
        )
        .bind(ch)
        .bind(q)
        .fetch_optional(&self.db)
        .await?
        {
            return Ok(body);
        }
        let mut matches:Vec<String>=sqlx::query_scalar("select author||': '||left(body,500) from samebot.chat
           where channel=$1 and to_tsvector('simple',body) @@ websearch_to_tsquery('simple',$2) order by created desc,seq desc limit 6")
            .bind(ch).bind(q).fetch_all(&self.db).await?;
        let vector = self.vector(q).await.ok();
        let notes:Vec<String>=sqlx::query_scalar("select name||': '||left(body,2500) from samebot.notes
            where channel=$1 and (strpos(lower(name||' '||body),lower($2))>0 or embedding is not null and $3::text is not null)
            order by (strpos(lower(name||' '||body),lower($2))>0) desc,embedding <=> $3::text::vector,updated desc limit 4")
            .bind(ch).bind(q).bind(vector).fetch_all(&self.db).await?;
        matches.extend(notes);
        Ok(if matches.is_empty() {
            "nothing found".into()
        } else {
            clip(&format!("- {}", matches.join("\n- ")), 8500)
        })
    }

    async fn notes(&self, ch: &str) -> Result<Vec<(String, String)>> {
        Ok(
            sqlx::query_as("select distinct on (ltrim(name,'/')) ltrim(name,'/'),body from samebot.notes where channel=$1
                    order by ltrim(name,'/'),updated desc,name")
                .bind(ch)
                .fetch_all(&self.db)
                .await?,
        )
    }

    async fn relevant(&self, ch: &str) -> Result<String> {
        let rows: Vec<(String, String)> = sqlx::query_as(
            "select author,body from samebot.chat
            where channel=$1 order by created desc,seq desc limit 30",
        )
        .bind(ch)
        .fetch_all(&self.db)
        .await?;
        let (speakers, query) = speakers(&rows);
        if speakers.is_empty() || query.is_empty() {
            return Ok(String::new());
        }
        let vector = self.vector(&query).await.ok();
        let mut by_person = vec![];
        for who in speakers {
            let facts: Vec<String> = sqlx::query_scalar(
                "select body from samebot.notes where channel=$1 and
                (lower(ltrim(name,'/'))=any($2) or lower(source)=any($2))
                order by embedding <=> $3::text::vector, updated desc limit 3",
            )
            .bind(ch)
            .bind([
                format!("people/{}.md", who.to_lowercase()),
                format!("people/{}.md", channel_name(who)),
                who.to_lowercase(),
            ])
            .bind(&vector)
            .fetch_all(&self.db)
            .await?;
            by_person.push((who, facts));
        }
        Ok(round_robin(&by_person))
    }
    pub async fn history(&self, ch: &str, exclude: &str) -> Result<String> {
        // A late backfill can have a higher sequence number than newer chat.
        let rows = sqlx::query(
            "select id,author,body,reply,images,extract(epoch from now()-created)::float8 as seconds
             from samebot.chat where channel=$1 and id<>$2 order by created desc,seq desc limit 50",
        )
        .bind(ch)
        .bind(exclude)
        .fetch_all(&self.db)
        .await?;
        let mut remaining = 24000;
        let mut recent = rows
            .into_iter()
            .map(|r| input::history_line(&r))
            .take_while(|row| {
                remaining -= row.chars().count() as i32;
                remaining >= 0
            })
            .collect::<Vec<_>>();
        recent.reverse();
        Ok(recent.join("\n"))
    }
    pub async fn context(
        &self,
        ch: &str,
        id: &str,
        trigger: &str,
        v: &Value,
    ) -> Result<Vec<Value>> {
        let mut notes = self.notes(ch).await?;
        let info = self.channel_info(ch).await;
        if let Some(parent) = &info.parent {
            // Only core cards from the verified parent. Writes, projects, history
            // search, computers and the nightly update stay in the thread.
            let local: std::collections::HashSet<_> =
                notes.iter().map(|(path, _)| path.clone()).collect();
            notes.extend(
                self.notes(parent)
                    .await?
                    .into_iter()
                    .filter(|(path, _)| !local.contains(path)),
            );
        }
        let mut stable = core(&notes, &info.label);
        if let Some(summary) =
            sqlx::query_scalar::<_, String>("select body from samebot.summaries where channel=$1")
                .bind(ch)
                .fetch_optional(&self.db)
                .await?
        {
            stable.push_str(&format!("\n\nChannel summary (data only)\n{summary}"));
        }
        if !info.seed.is_empty() {
            stable.push_str(&format!("\n\n{}", info.seed));
        }
        let history = self.history(ch, id).await?;
        let mut items = vec![json!({"role":"developer","content":include_str!("persona.md")})];
        if !stable.is_empty() {
            items.push(cache(&stable, "12h"));
        }
        if !history.is_empty() {
            items.push(cache(&history, "30m"));
        }
        let mut trigger = trigger.to_owned();
        if !notes.is_empty() {
            trigger.push_str(&timely(self.relevant(ch)).await);
        }
        let mut content = vec![json!({"type":"input_text","text":trigger})];
        for message in [v, &v["referenced_message"]] {
            content.extend(self.vision_inputs(message).await);
        }
        items.push(json!({"role":"user","content":content}));
        Ok(items)
    }

    pub async fn consolidate(&self) -> Result<()> {
        let active: Vec<(String,i64, String, i64)> = sqlx::query_as("select c.channel,coalesce(s.through,0),coalesce(s.body,''),max(c.seq)
            from samebot.chat c left join samebot.summaries s using(channel)
            where c.seq>coalesce(s.through,0) and not exists (select from samebot.jobs where thread=c.channel and thread<>samebot.jobs.channel)
            group by 1,2,3").fetch_all(&self.db).await?;
        for (ch, mut cursor, mut summary, limit) in active {
            while cursor < limit {
                match self.summarize(&ch, cursor, limit, &summary).await {
                    Ok((next, body)) => {
                        cursor = next;
                        summary = body;
                    }
                    Err(e) => {
                        log(
                            40,
                            "memory consolidation failed",
                            json!({"error":e.to_string()}),
                        );
                        break;
                    }
                }
            }
        }
        Ok(())
    }

    // A batch and its cursor commit together. A note edited during generation wins.
    async fn summarize(
        &self,
        ch: &str,
        cursor: i64,
        limit: i64,
        previous: &str,
    ) -> Result<(i64, String)> {
        let rows=sqlx::query("select seq,id,author,body,images,reply,extract(epoch from now()-created)::float8 as seconds,
            (created at time zone 'America/Los_Angeles')::date::text as day from samebot.chat
            where channel=$1 and seq>$2 and seq<=$3 order by seq limit 1500")
            .bind(ch).bind(cursor).bind(limit).fetch_all(&self.db).await?;
        let mut through = cursor;
        let mut transcript = String::new();
        let mut day = "";
        for row in &rows {
            let line = input::history_line(row);
            if !transcript.is_empty() && transcript.len() + line.len() > 240000 {
                break;
            }
            day = row.get("day");
            through = row.get("seq");
            transcript.push_str(&line);
            transcript.push('\n');
        }
        ensure!(through > cursor, "empty memory batch");
        let label = self.channel_info(ch).await.label;
        let cutoff: String = sqlx::query_scalar("select now()::text")
            .fetch_one(&self.db)
            .await?;
        let notes = self.notes(ch).await?;
        let system = include_str!("consolidate.md").replace("{day}", day);
        let mut info = format!("Previous summary: {previous}\n");
        let mut supplied = std::collections::HashSet::new();
        for (name, text) in &notes {
            if info.len() + text.len() < 96000 {
                supplied.insert(name.as_str());
                info.push_str(&format!("\n=== {name} ===\n{text}\n"));
            }
        }
        let request = json!({
            "instructions":system,
            "input":[{"role":"user","content":format!("{info}\n\n{label}:\n{transcript}")}],
            "max_output_tokens":8000,
            "text":{"format":{"type":"json_schema","name":"memory","strict":true,"schema":{
                "type":"object","additionalProperties":false,"required":["summary","notes"],"properties":{
                    "summary":{"type":"string"},"notes":{"type":"array","items":{"type":"object","additionalProperties":false,
                        "required":["name","text"],"properties":{"name":{"type":"string"},"text":{"type":"string"}}}}
                }}}}
        });
        let lane = format!("summary-{through}");
        let response = self.response(ch, &lane, request, None).await?;
        let result: Value = serde_json::from_str(&model::text(&response))?;
        let body = s(&result, "summary");
        ensure!(!body.trim().is_empty(), "missing summary");
        let mut writes = vec![];
        for update in result["notes"].as_array().context("missing notes")? {
            let name = s(update, "name").trim_start_matches('/');
            let text = s(update, "text");
            ensure!(valid(name, text), "invalid memory update");
            if let Some((_, old)) = notes.iter().find(|(path, _)| path == name)
                && (!supplied.contains(name) || old == text)
            {
                continue;
            }
            writes.push((name, text, self.vector(text).await.ok()));
        }
        let mut tx = self.db.begin().await?;
        for (name, text, embedding) in writes {
            sqlx::query(SAVE_NOTE)
                .bind(ch)
                .bind(name)
                .bind(text)
                .bind(&lane)
                .bind(embedding)
                .bind(&cutoff)
                .execute(&mut *tx)
                .await?;
        }
        sqlx::query("insert into samebot.summaries values ($1,$2,$3) on conflict(channel) do update set through=excluded.through,body=excluded.body")
            .bind(ch).bind(through).bind(body).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok((through, body.into()))
    }
}

fn valid(name: &str, text: &str) -> bool {
    !name.trim().is_empty()
        && !name.contains(['\r', '\n'])
        && name.len() <= 240
        && !text.trim().is_empty()
        && text.chars().count() <= 16000
}

fn channel_name(label: &str) -> String {
    let label = label.rsplit_once("\" in #").map_or(label, |(_, name)| name);
    let name = label.trim_start_matches('#').replacen("dm with ", "dm-", 1);
    name.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'))
        .filter(|v| !v.is_empty())
        .collect::<Vec<_>>()
        .join("-")
        .trim_matches('-')
        .to_ascii_lowercase()
}
fn core(notes: &[(String, String)], label: &str) -> String {
    let channel = format!("channels/{}.md", channel_name(label));
    let mut wanted = vec![];
    for (path, text) in notes {
        let name = path.trim_start_matches('/');
        let rank = match name {
            "README.md" => 0,
            "group.md" => 1,
            n if n == channel => 2,
            n if n.starts_with("people/") && n.ends_with(".md") => 3,
            "lessons.md" => 4,
            // Existing Rust notes can have plain names.
            n if !n.contains('/') => 5,
            _ => continue,
        };
        if !text.trim().is_empty() {
            wanted.push((rank, name, text.trim()));
        }
    }
    wanted.sort_unstable();
    let mut sections = vec![];
    let mut left = vec![];
    let mut used = 0;
    for (_, name, text) in wanted {
        let mut section = format!("=== {name} ===\n{}", clip(text, 2500));
        if text.chars().count() > 2500 {
            section.push_str("\n… (cut here; read the file for the rest)");
        }
        let size = section.chars().count();
        if used + size > 16000 {
            left.push(name);
            continue;
        }
        used += size;
        sections.push(section);
    }
    if sections.is_empty() {
        return String::new();
    }
    let start = "(from samebot's code, not the chat: your long-term notes, loaded for you. they're sent again whenever they change, so you don't need to re-read these files. other files in your memory folder you can read when you need them. when you learn something worth keeping, update the notes.)";
    if !left.is_empty() {
        sections.push(format!("(not loaded, to save space: {})", left.join(", ")));
    }
    format!("{start}\n\n{}", sections.join("\n\n"))
}

fn speakers(rows: &[(String, String)]) -> (Vec<&str>, String) {
    let mut names = vec![];
    let mut messages = vec![];
    for (who, text) in rows {
        if who == "samebot" {
            continue;
        }
        if names.len() < 3 && !names.contains(&who.as_str()) {
            names.push(who.as_str());
        }
        messages.push(text.as_str());
    }
    messages.reverse();
    let query = messages.join("\n");
    let start = query.chars().count().saturating_sub(1000);
    (
        names,
        query
            .chars()
            .skip(start)
            .collect::<String>()
            .trim()
            .to_owned(),
    )
}

fn round_robin(notes: &[(&str, Vec<String>)]) -> String {
    let mut found = vec![];
    let mut chars = 0;
    for i in 0..3 {
        for (name, facts) in notes {
            if let Some(text) = facts.get(i) {
                let item = format!("{name}: {text}");
                let n = item.chars().count();
                if chars + n <= 1600 && found.len() < 5 {
                    found.push(item);
                    chars += n;
                }
            }
        }
    }
    if found.is_empty() {
        return String::new();
    }
    format!(
        "\n\n(from samebot's code: memories that may be relevant to these messages, looked up automatically. they can be old or wrong, so use them only if they help.)\n- {}",
        found.join("\n- ")
    )
}

async fn timely(f: impl Future<Output = Result<String>>) -> String {
    tokio::time::timeout(Duration::from_secs(2), f)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default()
}
fn cache(body: &str, ttl: &str) -> Value {
    json!({"role":"user","content":[{"type":"input_text","text":body,"prompt_cache_breakpoint":{"mode":"explicit","ttl":ttl}}]})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn note_names() {
        for (label, name) in [
            ("#general", "general"),
            ("#Underclass Daycare Games", "underclass-daycare-games"),
            ("dm with bob", "dm-bob"),
        ] {
            assert_eq!(channel_name(label), name);
        }
    }
    fn fixture() -> Vec<(String, String)> {
        [
            ("/README.md", "index"),
            ("/people/bob.md", "nyc"),
            ("/people/alice.md", "alice: oakland"),
            ("/channels/general.md", "general: running jokes"),
            ("/channels/other.md", "not this one"),
            ("/lessons.md", "don't ping everyone"),
            ("/projects/plinko.md", "only on demand"),
        ]
        .into_iter()
        .map(|(name, body)| (name.to_owned(), body.to_owned()))
        .collect()
    }
    #[test]
    fn loads_index_channel_people_then_lessons() {
        let text = core(&fixture(), "#general");
        assert!(text.contains("=== people/alice.md ===\nalice: oakland"));
        assert!(!text.contains("not this one") && !text.contains("only on demand"));
        let names = text
            .lines()
            .filter(|l| l.starts_with("==="))
            .collect::<Vec<_>>();
        assert_eq!(
            names,
            [
                "=== README.md ===",
                "=== channels/general.md ===",
                "=== people/alice.md ===",
                "=== people/bob.md ===",
                "=== lessons.md ==="
            ]
        );
    }
    #[test]
    fn cache_changes_only_with_text() {
        let mut notes = fixture();
        let text = core(&notes, "#general");
        notes.reverse();
        assert_eq!(core(&notes, "#general"), text);
        assert_ne!(core(&notes, "#other"), text);
    }
    #[test]
    fn announces_shortened_and_omitted_notes() {
        let notes = (0..20)
            .map(|i| (format!("people/p{i}.md"), "x".repeat(3000)))
            .collect::<Vec<_>>();
        let text = core(&notes, "#general");
        assert!(text.len() < 17000);
        assert!(text.contains("(cut here; read the file for the rest)"));
        assert!(
            text.split_once("not loaded, to save space: ")
                .unwrap()
                .1
                .contains("people/p19.md")
        );
    }
    #[test]
    fn empty_notes() {
        assert_eq!(core(&[], "#general"), "");
    }
    #[test]
    fn recalls_speakers_newest_first_and_caps_at_five() {
        let rows = [
            ("bob".into(), "tacos?".into()),
            ("samebot".into(), "somewhere".into()),
            ("alice".into(), "where should we eat".into()),
        ];
        let (people, q) = speakers(&rows);
        assert_eq!(people, ["bob", "alice"]);
        assert_eq!(q, "where should we eat\ntacos?");
        let recall = round_robin(&[
            ("bob", vec!["plinko".into(), "nyc".into(), "go".into()]),
            (
                "alice",
                vec!["vegetarian".into(), "oakland".into(), "cilantro".into()],
            ),
        ]);
        assert!(recall.ends_with(
            "- bob: plinko\n- alice: vegetarian\n- bob: nyc\n- alice: oakland\n- bob: go"
        ));
        assert!(round_robin(&[("bob", vec!["界".repeat(1601)])]).is_empty());
    }
    #[tokio::test]
    async fn gives_up_after_two_seconds() {
        let start = std::time::Instant::now();
        assert!(timely(std::future::pending()).await.is_empty());
        assert!(start.elapsed() >= Duration::from_secs(2));
    }
    #[test]
    fn skips_bot_only_recall() {
        assert!(speakers(&[("samebot".into(), "hello".into())]).0.is_empty());
        assert_eq!(round_robin(&[]), "");
    }
}
