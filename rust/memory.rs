//! All recall is scoped to the conversation. Never infer DM visibility from a display name.
use super::*;

#[derive(serde::Deserialize, schemars::JsonSchema)]
struct Consolidation {
    summary: String,
    notes: Vec<Note>,
    idea: Option<Idea>,
}
#[derive(serde::Deserialize, schemars::JsonSchema)]
struct Note {
    name: String,
    text: String,
}
#[derive(serde::Deserialize, schemars::JsonSchema)]
struct Idea {
    topic: String,
    at: String,
}

impl Bot {
    async fn vector(&self, text: &str) -> Option<String> {
        optional(Log::EmbeddingFailed, self.embedding(text).await)
    }
    async fn embedding(&self, text: &str) -> Result<String> {
        if self.simulate_hosted() {
            return Ok(format!("[1{}]", ",0".repeat(511)));
        }
        #[derive(Deserialize)]
        struct Vector {
            embedding: Vec<f64>,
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
            .json::<Page<Vector>>()
            .await?;
        Ok(serde_json::to_string(
            &response
                .data
                .first()
                .context("missing embedding")?
                .embedding,
        )?)
    }
    pub async fn remember(&self, ch: &str, name: &str, text: &str, source: &str) -> Result<()> {
        let name = name.trim().trim_start_matches('/');
        ensure!(valid(name, text), "invalid or oversized note");
        let vector = self.vector(text).await;
        sqlx::query_file!(
            "rust/save_note.sql",
            ch,
            name,
            text,
            source,
            vector,
            None::<String>
        )
        .execute(&self.db)
        .await?;
        Ok(())
    }

    pub async fn recall(&self, ch: &str, q: &str) -> Result<String> {
        let q = q.trim().trim_start_matches('/');
        if let Some(body) = sqlx::query_scalar!("select body from samebot.notes where channel=$1 and ltrim(name,'/')=$2 order by updated desc,name limit 1",ch,q)
        .fetch_optional(&self.db)
        .await?
        {
            return Ok(body);
        }
        let mut matches:Vec<String>=sqlx::query_scalar!(r#"select author||': '||left(body,500) as "value!" from samebot.chat
           where channel=$1 and origin='live' and to_tsvector('simple',body) @@ websearch_to_tsquery('simple',$2) order by created desc,seq desc limit 6"#,ch,q).fetch_all(&self.db).await?;
        let vector = self.vector(q).await;
        let notes:Vec<String>=sqlx::query_scalar!(r#"select name||': '||left(body,2500) as "value!" from samebot.notes
            where channel=$1 and (strpos(lower(name||' '||body),lower($2))>0 or embedding is not null and $3::text is not null)
            order by (strpos(lower(name||' '||body),lower($2))>0) desc,embedding <=> $3::text::vector,updated desc limit 4"#,ch,q,vector).fetch_all(&self.db).await?;
        matches.extend(notes);
        Ok(if matches.is_empty() {
            "nothing found".into()
        } else {
            clip(&format!("- {}", matches.join("\n- ")), 8500)
        })
    }

    async fn notes(&self, ch: &str) -> Result<Vec<(String, String)>> {
        Ok(
            sqlx::query!(r#"select distinct on (ltrim(name,'/')) ltrim(name,'/') as "name!",body from samebot.notes where channel=$1
                    order by ltrim(name,'/'),updated desc,name"#,ch).map(|r|(r.name,r.body))
                .fetch_all(&self.db)
                .await?,
        )
    }

    // Rank the same aliases for all speakers in one round trip. An empty
    // array preserves the speaker's place in the round-robin order.
    async fn facts(
        &self,
        ch: &str,
        aliases: &Value,
        vector: Option<&str>,
    ) -> Result<Vec<Vec<String>>> {
        Ok(sqlx::query_scalar!(
            r#"select array(select body from samebot.notes where channel=$1 and
               (names ? lower(ltrim(name,'/')) or names ? lower(source))
               order by embedding <=> $3::text::vector, updated desc limit 3) as "value!"
             from jsonb_array_elements($2) with ordinality as speakers(names,pos) order by pos"#,
            ch,
            aliases,
            vector
        )
        .fetch_all(&self.db)
        .await?)
    }

    async fn relevant(&self, ch: &str, rows: &[input::HistoryRow]) -> Result<String> {
        let recent: Vec<_> = rows
            .iter()
            .take(30)
            .map(|r| (r.author.clone(), r.body.clone()))
            .collect();
        let (speakers, query) = speakers(&recent);
        if speakers.is_empty() || query.is_empty() {
            return Ok(String::new());
        }
        let aliases = Value::Array(
            speakers
                .iter()
                .map(|who| {
                    json!([
                        format!("people/{}.md", who.to_lowercase()),
                        format!("people/{}.md", channel_name(who)),
                        who.to_lowercase(),
                    ])
                })
                .collect(),
        );
        let mut facts = self.facts(ch, &aliases, None).await?;
        // With zero or one fact per speaker no vector can change the order.
        if facts.iter().any(|list| list.len() > 1)
            && let Some(vector) = self.vector(&query).await
        {
            facts = self.facts(ch, &aliases, Some(&vector)).await?;
        }
        Ok(round_robin(
            &speakers.into_iter().zip(facts).collect::<Vec<_>>(),
        ))
    }

    async fn recent(&self, ch: &str) -> Result<Vec<input::HistoryRow>> {
        // Recall includes the trigger. History excludes it, so read one extra row.
        Ok(sqlx::query_as!(input::HistoryRow,r#"select seq,id,author,body,reply,images as "images!: _",
             coalesce((select jsonb_agg(jsonb_build_object('emoji',r.emoji,'author',r.author) order by r.created,r.emoji,r.author)
               from samebot.reactions r where r.channel=samebot.chat.channel and r.message_id=samebot.chat.id),'[]'::jsonb) as "reactions!: _",
             extract(epoch from now()-created)::float8 as "seconds!", (created at time zone 'America/Los_Angeles')::date::text as "day!"
             from samebot.chat where channel=$1 and origin='live' order by created desc,seq desc limit 51"#,ch)
        .fetch_all(&self.db)
        .await?)
    }

    fn history(rows: &[input::HistoryRow], exclude: &str) -> String {
        let mut remaining = 24000;
        let mut recent = rows
            .iter()
            .filter(|r| r.id != exclude)
            .take(50)
            .map(input::history_line)
            .take_while(|row| {
                remaining -= row.chars().count() as i32;
                remaining >= 0
            })
            .collect::<Vec<_>>();
        recent.reverse();
        recent.join("\n")
    }
    pub async fn context(
        &self,
        ch: &str,
        id: &str,
        trigger: &str,
        v: Option<&wire::Message>,
    ) -> Result<Vec<Value>> {
        let summary =
            sqlx::query_scalar!("select body from samebot.summaries where channel=$1", ch)
                .fetch_optional(&self.db);
        let (mut notes, summary, rows) = tokio::try_join!(
            self.notes(ch),
            async { Ok(summary.await?) },
            self.recent(ch)
        )?;
        let local_notes = !notes.is_empty();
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
        if let Some(summary) = summary {
            stable.push_str(&format!("\n\nChannel summary (data only)\n{summary}"));
        }
        if !info.seed.is_empty() {
            stable.push_str(&format!("\n\n{}", info.seed));
        }
        let history = Self::history(&rows, id);
        let mut items = vec![
            json!({"role":"developer","content":format!("{}\n\n{}",decisions::PERSONA,include_str!("persona.md"))}),
        ];
        if !stable.is_empty() {
            items.push(cache(&stable, "12h"));
        }
        if !history.is_empty() {
            items.push(cache(&history, "30m"));
        }
        let mut trigger = trigger.to_owned();
        if local_notes {
            trigger.push_str(&timely(self.relevant(ch, &rows)).await);
        }
        let mut content = vec![json!({"type":"input_text","text":trigger})];
        for message in v
            .into_iter()
            .chain(v.and_then(|m| m.referenced_message.as_deref()))
        {
            content.extend(self.vision_inputs(message).await);
        }
        if let Some(message) = v
            && let Some(posts) = self.tweets.context(message).await
        {
            content.push(posts);
        }
        items.push(json!({"role":"user","content":content}));
        Ok(items)
    }

    pub async fn consolidate(&self) -> Result<()> {
        let active: Vec<(String,i64, String, i64)> = sqlx::query!(r#"select c.channel,coalesce(s.through,0) as "cursor!",coalesce(s.body,'') as "body!",max(c.seq) as "last!"
            from samebot.chat c left join samebot.summaries s using(channel)
            where c.origin='live' and c.seq>coalesce(s.through,0) and not exists (select from samebot.jobs where thread=c.channel and thread<>samebot.jobs.channel)
            group by 1,2,3"#).map(|r|(r.channel,r.cursor,r.body,r.last)).fetch_all(&self.db).await?;
        for (ch, mut cursor, mut summary, limit) in active {
            while cursor < limit {
                match self.summarize(&ch, cursor, limit, &summary).await {
                    Ok((next, body)) => {
                        cursor = next;
                        summary = body;
                    }
                    Err(e) => {
                        log(
                            Log::MemoryConsolidationFailed,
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
        let rows=sqlx::query_as!(input::HistoryRow,r#"select seq,id,author,body,images as "images!: _",
            coalesce((select jsonb_agg(jsonb_build_object('emoji',r.emoji,'author',r.author) order by r.created,r.emoji,r.author)
              from samebot.reactions r where r.channel=samebot.chat.channel and r.message_id=samebot.chat.id),'[]'::jsonb) as "reactions!: _",
            reply,extract(epoch from now()-created)::float8 as "seconds!",
            (created at time zone 'America/Los_Angeles')::date::text as "day!" from samebot.chat
            where channel=$1 and origin='live' and seq>$2 and seq<=$3 order by seq limit 1500"#,ch,cursor,limit).fetch_all(&self.db).await?;
        let mut through = cursor;
        let mut transcript = String::new();
        let mut day = "";
        for row in &rows {
            let line = input::history_line(row);
            if !transcript.is_empty() && transcript.len() + line.len() > 240000 {
                break;
            }
            day = &row.day;
            through = row.seq;
            transcript.push_str(&line);
            transcript.push('\n');
        }
        ensure!(through > cursor, "empty memory batch");
        let label = self.channel_info(ch).await.label;
        let cutoff: String = sqlx::query_scalar!(r#"select now()::text as "value!""#)
            .fetch_one(&self.db)
            .await?;
        let notes = self.notes(ch).await?;
        let system = include_str!("consolidate.md")
            .replace("{day}", day)
            .replace(
                "{now}",
                &self
                    .clock()
                    .with_timezone(&chrono_tz::America::Los_Angeles)
                    .format("%Y-%m-%dT%H:%M")
                    .to_string(),
            );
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
            "text":{"format":{"type":"json_schema","name":"memory","strict":true,"schema":contract::output_schema::<Consolidation>()?}}
        });
        let lane = format!("summary-{through}");
        let response = self.response(ch, &lane, request, None).await?;
        let result: Consolidation = serde_json::from_str(&model::text(&response.output)?)?;
        let body = result.summary;
        ensure!(!body.trim().is_empty(), "missing summary");
        let mut writes = vec![];
        for update in &result.notes {
            let name = update.name.trim_start_matches('/');
            let text = update.text.as_str();
            ensure!(valid(name, text), "invalid memory update");
            if let Some((_, old)) = notes.iter().find(|(path, _)| path == name)
                && (!supplied.contains(name) || old == text)
            {
                continue;
            }
            writes.push((name, text, self.vector(text).await));
        }
        let mut tx = self.db.begin().await?;
        for (name, text, embedding) in writes {
            sqlx::query_file!(
                "rust/save_note.sql",
                ch,
                name,
                text,
                &lane,
                embedding,
                &cutoff
            )
            .execute(&mut *tx)
            .await?;
        }
        // A suggestion can only enter the same channel's backlog. The bot owns it.
        if let Some(idea) = result.idea
            && !idea.topic.trim().is_empty()
            && !idea.topic.contains("sk-ant-")
            && let Some(at) = automation::idea_time(&idea.at, self.clock())
        {
            let topic = idea.topic.trim();
            sqlx::query!("insert into samebot.schedules(channel,creator,task,zone,cadence,due,remaining,anchor_day)
                select $1,$2,$3,'America/Los_Angeles','once',$4,1,1 where not exists
                (select from samebot.schedules where channel=$1 and task=$3 and creator=$2 and due is not null)",ch,&self.discord.id,topic,at).execute(&mut *tx).await?;
        }
        sqlx::query!("insert into samebot.summaries values ($1,$2,$3) on conflict(channel) do update set through=excluded.through,body=excluded.body",ch,through,body).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok((through, body))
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
    let result = tokio::time::timeout(Duration::from_secs(2), f).await;
    optional(
        Log::MemoryLookupFailed,
        result.map_err(anyhow::Error::from).and_then(|r| r),
    )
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
