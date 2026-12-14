use super::*;
use sqlx::{FromRow, Row};

// A restart alone must never trigger a conversation starter. Only activity
// from a person in the main channel arms the 90-minute timer.
#[derive(Default)]
pub struct Activity {
    last: Option<(String, std::time::Instant)>,
    messages: u8,
    last_saved: Option<i64>,
}

impl Activity {
    fn message(&mut self, id: &str) -> bool {
        self.last = Some((id.into(), std::time::Instant::now()));
        self.messages = (self.messages + 1) % 6;
        self.messages == 0
    }

    pub fn idle(&self) -> Option<String> {
        self.last
            .as_ref()
            .filter(|(_, at)| at.elapsed() >= Duration::from_secs(90 * 60))
            .map(|(id, _)| id.clone())
    }
}

pub fn tool() -> Value {
    json!({
        "type":"function", "name":"scrapbook", "strict":true,
        "description":"The scrapbook of memorable quotes from the chat. action 'random' posts a random quote; 'search' posts quotes matching query; 'context' posts the conversation around the quote in query; 'delete' removes the quote in query. Results post to the channel.",
        "parameters":{"type":"object","additionalProperties":false,"required":["action","query"],"properties":{
            "action":{"type":"string","enum":["random","search","context","delete"]},
            "query":{"type":["string","null"],"description":"Search text, or the exact quote for context/delete."}
        }}
    })
}

struct Message {
    id: String,
    author: String,
    content: String,
    timestamp: i64,
}

fn detection(messages: &[Message]) -> Value {
    let candidates = &messages[messages.len().saturating_sub(40)..];
    let mut criteria = json!({"none":"Nothing stands out"});
    let lines = candidates
        .iter()
        .map(|m| {
            criteria[&m.id] = json!(format!("{}: {}", m.author, clip(&m.content, 200)));
            format!("[{}] {}: {}", m.id, m.author, m.content)
        })
        .collect::<Vec<_>>()
        .join("\n");
    json!({
        "model":"~typesafe/jev-latest",
        "state":format!("Recent Discord chat messages, each prefixed with its ID:\n\n{lines}"),
        "questions":{"key_message":{
            "type":"choice",
            "instructions":r#"Is any single message exceptionally memorable or quotable: genuinely hilarious, unexpectedly profound, or a memorable inside-joke moment worth reminiscing about later? Be very conservative; most conversations have nothing worth saving. Routine conversation, generic statements and bot messages never count. Pick its ID, or "none" if nothing stands out."#,
            "criteria":criteria
        }}
    })
}

fn context_window(messages: &[Message], index: usize) -> Value {
    Value::Array(
        messages[index.saturating_sub(10)..messages.len().min(index + 11)]
            .iter()
            .map(|m| json!({"author":m.author,"content":m.content,"timestamp":m.timestamp}))
            .collect(),
    )
}

const IMAGE_SYSTEM: &str = r#"You write image generation prompts based on chat conversations.

Pick one lane and commit to it:
- ONE clear subject or scene — not a collage of everything mentioned
- ONE visual style (photograph, illustration, diagram, still life, landscape, etc.)
- ONE focal point

Include people only if a specific person is central to the joke or moment. Use at most one person unless the conversation is explicitly about multiple people together. Do not cram in every participant. Name people by their chat name.

Skip surrealism by default. Prefer concrete, readable images. Literal or stylized depictions are fine.

Keep the prompt concise (under 80 words). Describe what the image shows, not the conversation."#;

struct Memory {
    key_message: String,
    author: String,
    context: Value,
}

impl<'r> FromRow<'r, sqlx::postgres::PgRow> for Memory {
    fn from_row(r: &'r sqlx::postgres::PgRow) -> sqlx::Result<Self> {
        Ok(Self {
            key_message: r.try_get("key_message")?,
            author: r.try_get("author")?,
            context: r.try_get("context")?,
        })
    }
}

impl Memory {
    fn quote(&self) -> String {
        format!("> {}\n— {}", self.key_message, self.author)
    }

    fn context_text(&self) -> String {
        self.context
            .as_array()
            .into_iter()
            .flatten()
            .map(|m| format!("<{}> {}", s(m, "author"), s(m, "content")))
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn prompt(&self) -> String {
        format!(
            "Write an image prompt inspired by this conversation moment:\n\nConversation context:\n{}\n\nKey quote: \"{}\" - {}",
            self.context_text(),
            self.key_message,
            self.author
        )
    }
}

impl Bot {
    pub async fn scrapbook_activity(&self, ch: &str, id: &str, v: &Value) -> Result<()> {
        if ch == self.home && input::regular(v) && self.scrapbook_state.lock().unwrap().message(id)
        {
            // Keep the detection request off the critical path of the triggering turn.
            self.ingest(
                "SCHEDULE",
                json!({"id":format!("detect-{id}"),"channel_id":ch,"task":"detect","last":id}),
            )
            .await?;
        }
        Ok(())
    }
    pub async fn detect_quote(&self, id: &str) -> Result<()> {
        let Ok(key) = required("OPENROUTER_API_KEY") else {
            return Ok(());
        };
        let messages: Vec<Message>=sqlx::query(
            "select * from (select seq,id,author,body,(extract(epoch from created)*1000)::bigint as stamp
            from samebot.chat where channel=$1 and seq <= (select seq from samebot.chat where id=$2)
            order by created desc,seq desc limit 50) recent where author<>'samebot' order by stamp,seq"
        ).bind(&self.home).bind(id).fetch_all(&self.db).await?.into_iter()
            .map(|row|Message{id:row.get("id"),author:row.get("author"),content:row.get("body"),timestamp:row.get("stamp")}).collect();
        if messages.len() < 3 {
            return Ok(());
        }
        let result = self.decisions(&key, detection(&messages)).await;
        let answer = &result["key_message"];
        if answer["type"] != "choice" || answer["confidence"].as_f64().unwrap_or_default() < 0.7 {
            return Ok(());
        }
        let Some(i) = messages.iter().position(|m| m.id == s(answer, "choice")) else {
            return Ok(());
        };
        let m = &messages[i];
        if i < messages.len().saturating_sub(40)
            || self
                .scrapbook_state
                .lock()
                .unwrap()
                .last_saved
                .is_some_and(|last| m.timestamp - last < 60000)
        {
            return Ok(());
        }
        let saved=sqlx::query(
            "insert into public.scrapbook_memories(key_message,author,context)
            select $1,$2,$3 where not exists(select 1 from public.scrapbook_memories where key_message=$1)"
        ).bind(&m.content).bind(&m.author).bind(context_window(&messages,i)).execute(&self.db).await?;
        if saved.rows_affected() > 0 {
            self.scrapbook_state.lock().unwrap().last_saved = Some(m.timestamp);
        }
        Ok(())
    }

    async fn scrapbook_picture(
        &self,
        id: &str,
        m: &Memory,
        quality: bool,
    ) -> Result<(String, &'static str, Vec<u8>)> {
        let idea=self.structured(&self.home,id,IMAGE_SYSTEM,&m.prompt(),&[],json!({
            "type":"object","additionalProperties":false,"required":["prompt"],
            "properties":{"prompt":{"type":"string","description":"The image generation prompt"}}
        })).await?;
        let prompt = s(&idea, "prompt").trim();
        ensure!(!prompt.is_empty(), "missing illustration prompt");
        let (ext, bytes) = self.still(prompt, "16:9", quality).await?;
        Ok((prompt.to_owned(), ext, bytes))
    }

    async fn random_memory(&self) -> Result<Option<Memory>> {
        Ok(
            sqlx::query_as("select * from public.scrapbook_memories order by random() limit 1")
                .fetch_optional(&self.db)
                .await?,
        )
    }

    pub async fn idle_scrapbook(&self, id: &str, last: &str) -> Result<()> {
        let stale = self
            .scrapbook_state
            .lock()
            .unwrap()
            .last
            .as_ref()
            .is_some_and(|(current, _)| current != last);
        if stale {
            return Ok(());
        }
        if let Some(m) = self.random_memory().await? {
            self.post_memories(id, &[m], true).await?;
            let mut state = self.scrapbook_state.lock().unwrap();
            if state
                .last
                .as_ref()
                .is_some_and(|(current, _)| current == last)
            {
                state.last = None
            }
        }
        Ok(())
    }

    async fn post_memories(&self, id: &str, memories: &[Memory], idle: bool) -> Result<()> {
        // Render up to five matches together. Preserve search rank when posting.
        let pictures =
            futures_util::future::join_all(memories.iter().enumerate().map(|(i, m)| async move {
                let key = format!("{id}-{i}");
                let picture = self.scrapbook_picture(&key, m, idle).await;
                (key, m, picture)
            }))
            .await;
        for (key, m, picture) in pictures {
            if idle && automation::quiet(self.clock()) {
                return Ok(());
            }
            let quote = m.quote();
            if idle || picture.is_err() {
                self.say(&key, &self.home, &quote).await?;
            }
            match picture {
                Ok((prompt, ext, bytes)) => {
                    let base = if idle {
                        "scrapbook-memory"
                    } else {
                        "samebot-image"
                    };
                    let message = self
                        .discord
                        .upload(
                            &self.home,
                            &format!("{base}.{ext}"),
                            bytes,
                            if idle { "" } else { &quote },
                            &media::prompt_chain("", &prompt),
                            if idle {
                                discord::edit_button(true)
                            } else {
                                json!([])
                            },
                        )
                        .await?;
                    self.record_media(&self.home, &message).await;
                }
                Err(_) => log(40, "scrapbook illustration unavailable", json!({})),
            }
        }
        Ok(())
    }

    pub async fn scrapbook(&self, ch: &str, id: &str, args: &Value) -> Result<Value> {
        ensure!(ch == self.home, "scrapbook requires the main channel");
        let query = s(args, "query");
        let output = match s(args, "action") {
            "random" => {
                let Some(m) = self.random_memory().await? else {
                    return Ok(json!("the scrapbook is empty"));
                };
                self.post_memories(id, std::slice::from_ref(&m), false)
                    .await?;
                format!("posted: \"{}\" by {}", m.key_message, m.author)
            }
            "search" => {
                let results:Vec<Memory>=sqlx::query_as(
                    "with terms as (select replace(plainto_tsquery('english',$1)::text,' & ',' | ')::tsquery q)
                    select m.* from public.scrapbook_memories m,terms
                    where to_tsvector('english',key_message) @@ q
                    order by ts_rank(to_tsvector('english',key_message),q) desc limit 5"
                ).bind(query).fetch_all(&self.db).await?;
                if results.is_empty() {
                    return Ok(json!("no matching quotes"));
                }
                self.post_memories(id, &results, false).await?;
                let posted = results
                    .iter()
                    .map(|m| format!("\"{}\" by {}", m.key_message, m.author))
                    .collect::<Vec<_>>();
                format!("posted {}: {}", posted.len(), posted.join("; "))
            }
            "context" | "delete" => {
                ensure!(!query.is_empty(), "missing quote");
                let sql = if args["action"] == "delete" {
                    "delete from public.scrapbook_memories where id=(select id from public.scrapbook_memories where key_message=$1 limit 1) returning *"
                } else {
                    "select * from public.scrapbook_memories where key_message=$1 limit 1"
                };
                let Some(m): Option<Memory> = sqlx::query_as(sql)
                    .bind(query)
                    .fetch_optional(&self.db)
                    .await?
                else {
                    return Ok(json!("couldn't find that quote"));
                };
                if args["action"] == "context" {
                    self.say(
                        id,
                        ch,
                        &format!(
                            "**context for \"{}\":**\n```\n{}\n```",
                            m.key_message,
                            m.context_text()
                        ),
                    )
                    .await?;
                    "posted the context".into()
                } else {
                    "deleted it".into()
                }
            }
            _ => anyhow::bail!("unknown scrapbook action"),
        };
        Ok(json!(output))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_human_activity_arms_the_idle_timer_and_every_sixth_triggers_detection() {
        let mut activity = Activity::default();
        assert_eq!(activity.idle(), None);
        for n in 1..=12 {
            assert_eq!(activity.message(&n.to_string()), n % 6 == 0)
        }
        assert_eq!(activity.idle(), None);
        activity.last.as_mut().unwrap().1 -= Duration::from_secs(90 * 60);
        assert_eq!(activity.idle().as_deref(), Some("12"));
        activity.message("13");
        assert_eq!(activity.idle(), None);
    }

    #[test]
    fn selection_looks_at_forty_but_saves_only_the_surrounding_ten_each_way() {
        let messages: Vec<_> = (0..50)
            .map(|n| Message {
                id: n.to_string(),
                author: "alice".into(),
                content: format!("message {n}"),
                timestamp: n,
            })
            .collect();
        let question = &detection(&messages)["questions"]["key_message"];
        let criteria = question["criteria"].as_object().unwrap();
        assert_eq!(criteria.len(), 41);
        assert!(!criteria.contains_key("9"));
        assert_eq!(criteria["none"], "Nothing stands out");
        assert_eq!(criteria["10"], "alice: message 10");
        let context = context_window(&messages, 10);
        assert_eq!(context.as_array().unwrap().len(), 21);
        assert_eq!(context[0]["content"], "message 0");
        assert_eq!(context[20]["timestamp"], 20);
        assert_eq!(context_window(&messages, 49).as_array().unwrap().len(), 11);
    }
}
