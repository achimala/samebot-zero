use super::*;
use reqwest::Method;

impl Bot {
    pub async fn chat(&self, id: &str, ch: &str, mut message: Value) -> Result<()> {
        self.fill_reply(ch, &mut message).await;
        let v = &message;
        if !input::regular(v) {
            return Ok(());
        }
        if !self.channels.lock().unwrap().contains_key(ch)
            && let Err(e) = self.backfill(ch, id).await
        {
            log(40, "backfill failed", json!({"error":e.to_string()}));
        }
        let label = self.channel_info(ch).await.label;
        let text = s(v, "content");
        let reference = &v["referenced_message"];
        let line = self.record_message(ch, v).await?;
        let trigger = format!("{label}, messages since you last looked:\n{line}\n→ reply to this");
        if let Err(e) = self.scrapbook_activity(ch, id, v).await {
            log(
                40,
                "scrapbook detection failed",
                json!({"error":e.to_string()}),
            );
        }
        if !s(v, "guild_id").is_empty()
            && let Err(e) = self.special(ch, id, text).await
        {
            log(
                40,
                "special response failed",
                json!({"error":e.to_string()}),
            );
        }
        if !direct(v, &self.discord.id) {
            // A dedicated code review is already a conversation with the requester.
            if !reference.is_object()
                && self.review_pr(ch).await?.is_some()
                && self.can_review(ch, s(&v["author"], "id")).await?
            {
                return self.run_chat(id, ch, &trigger, v).await;
            }
            if self.participate(id, ch, v).await? {
                return self.run_chat(id, ch, &trigger, v).await;
            }
            return Ok(());
        }
        self.run_chat(id, ch, &trigger, v).await
    }
    async fn run_chat(&self, id: &str, ch: &str, trigger: &str, v: &Value) -> Result<()> {
        let future = self.turn(id, ch, trigger, v);
        tokio::pin!(future);
        let mut timer = tokio::time::interval(Duration::from_secs(8));
        let result = loop {
            tokio::select! {
            result=&mut future=>break result,
            _=timer.tick()=>{let _=self.discord.api(Method::POST,&format!("/channels/{ch}/typing"),Value::Null).await;}
            }
        };
        match result {
            Ok(msg) => self.say(id, ch, &msg).await,
            Err(e) => {
                let _ = self.react(ch, id, "⚠️").await;
                Err(e)
            }
        }
    }
    pub async fn say(&self, id: &str, ch: &str, text: &str) -> Result<()> {
        let mut rest = text.trim();
        let mut index = 0;
        while !rest.is_empty() {
            let chunk = discord::chunk_message(rest);
            let nonce = nonce(&format!("{id}-{index}"));
            let post=self.once(&format!("reply-{nonce}"),self.discord.api(Method::POST,&format!("/channels/{ch}/messages"),json!({"content":chunk,"allowed_mentions":{"parse":[]},"nonce":nonce,"enforce_nonce":true}))).await?;
            self.record(s(&post, "id"), ch, "samebot", chunk).await?;
            rest = rest[chunk.len()..].trim_start();
            index += 1;
        }
        Ok(())
    }
    async fn turn(&self, id: &str, ch: &str, trigger: &str, v: &Value) -> Result<String> {
        let saved: Option<Value> =
            sqlx::query_scalar("select items from samebot.turns where id=$1")
                .bind(id)
                .fetch_optional(&self.db)
                .await?;
        let fresh = saved.is_none();
        let mut items: Vec<Value> = match saved {
            Some(v) => serde_json::from_value(v)?,
            None => self.context(ch, id, trigger, v).await?,
        };
        if fresh && let Some(pr) = self.review_pr(ch).await? {
            items.insert(1,json!({"role":"developer","content":format!("This is the review thread for PR #{pr}. For requested changes, use start_fix with the feedback and issue=null to revise this PR in place. Do not file a new issue. For a question about capabilities explain how to request revisions.")}));
        }
        let mut prev: Option<String> = None;
        for step in 0..9 {
            let start = items.len();
            let mut calls = vec![];
            for item in items
                .iter()
                .rev()
                .take_while(|x| x["role"] != "user" && x["type"] != "function_call_output")
            {
                if item["type"] == "function_call" {
                    calls.push(item.clone())
                }
            }
            if calls.is_empty() && items.last().is_some_and(|i| i["role"] == "assistant") {
                return self.answer(ch, id, &items).await;
            }
            for call in calls.iter().rev() {
                let key = if call["name"] == "start_fix" {
                    format!("start-fix-{id}")
                } else {
                    format!("{id}-{}", s(call, "call_id"))
                };
                let result = if call["name"] == "read_images" {
                    // Refresh signed URLs on retry without retaining copies in actions.
                    self.tool(ch, id, v, call).await
                } else {
                    self.once(&key, self.tool(ch, id, v, call)).await
                };
                let output = match result {
                    Ok(value) if call["name"] == "read_images" => value,
                    Ok(value) => Value::String(value.to_string()),
                    Err(e) => {
                        log(
                            40,
                            "tool failed",
                            json!({"tool":call["name"],"error":e.to_string()}),
                        );
                        "Tool failed or was interrupted. Do not retry automatically.".into()
                    }
                };
                items.push(json!({"type":"function_call_output","call_id":call["call_id"],"output":output}));
            }
            ensure!(step < 8, "turn limit");
            let mut tools =
                crate::tools::definitions(ch == self.home, self.is_owner(s(&v["author"], "id")));
            tools.as_array_mut().unwrap().push(self.computer(ch).await?);
            let req = json!({"input":items,"include":["reasoning.encrypted_content"],"max_output_tokens":4096,"tools":tools});
            let r = self
                .response(
                    ch,
                    id,
                    req,
                    prev.as_ref().map(|p| (p.as_str(), &items[start..])),
                )
                .await?;
            let output = r["output"].as_array().context("missing output")?;
            if let Some(container) = output
                .iter()
                .rev()
                .find(|v| v["type"] == "code_interpreter_call")
                .and_then(|v| v["container_id"].as_str())
            {
                sqlx::query("insert into samebot.computers(channel,container) values($1,$2) on conflict(channel) do update set container=$2,used=now()")
                    .bind(ch).bind(container).execute(&self.db).await?;
            }
            items.extend(output.clone());
            sqlx::query("insert into samebot.turns values($1,$2) on conflict(id) do update set items=excluded.items").bind(id).bind(json!(items)).execute(&self.db).await?;
            if !output.iter().any(|i| i["type"] == "function_call") {
                return self.answer(ch, id, &items).await;
            }
            prev = Some(s(&r, "id").into());
        }
        anyhow::bail!("turn limit")
    }
}

fn direct(v: &Value, bot: &str) -> bool {
    let text = s(v, "content");
    s(v, "guild_id").is_empty()
        || text.to_lowercase().contains("samebot")
        || text.contains(&format!("<@{bot}>"))
        || text.contains(&format!("<@!{bot}>"))
        || v["mentions"]
            .as_array()
            .is_some_and(|ms| ms.iter().any(|m| m["id"] == bot))
        || v["referenced_message"]["author"]["id"] == bot
}
fn normalize_ascii(text: &str) -> String {
    let normalized = text.replace("\r\n", "\n");
    let art = if normalized.starts_with("```") {
        normalized.split_once('\n').map_or("", |(_, t)| t)
    } else {
        &normalized
    };
    let mut lines: Vec<_> = art
        .strip_suffix("\n```")
        .unwrap_or(art)
        .lines()
        .skip_while(|l| l.trim().is_empty())
        .collect();
    while lines.last().is_some_and(|l| l.trim().is_empty()) {
        lines.pop();
    }
    lines.join("\n")
}

impl Bot {
    async fn special(&self, ch: &str, id: &str, text: &str) -> Result<()> {
        let lower = text.to_lowercase();
        for (trigger, system, user) in SPECIALS {
            if !lower.contains(trigger) {
                continue;
            }
            self.once(&format!("{trigger}-{id}"),async{
                let (_,context)=self.recent_context(ch,false).await?;
                let request=json!({"instructions":system,"input":[
                    {"role":"user","content":format!("Recent conversation context:\n{context}")},
                    {"role":"user","content":user}
                ],"max_output_tokens":1200});
                let result=model::text(&self.response(ch,id,request,None).await?);
                let mut post=json!({"allowed_mentions":{"parse":[],"replied_user":false},"content":result.trim()});
                if trigger=="usa" {
                    post["content"]=json!(format!("```\n{}\n```",normalize_ascii(&result)));
                    post["message_reference"]=json!({"message_id":id,"fail_if_not_exists":false});
                }
                self.discord.api(Method::POST,&format!("/channels/{ch}/messages"),post).await
            }).await?;
        }
        Ok(())
    }
}
#[test]
fn direct_triggers() {
    for v in [
        json!({}),
        json!({"guild_id":"1","content":"SameBot?"}),
        json!({"guild_id":"1","content":"samebot"}),
        json!({"guild_id":"1","mentions":[{"id":"9"}]}),
        json!({"guild_id":"1","content":"<@!9>"}),
        json!({"guild_id":"1","referenced_message":{"author":{"id":"9"}}}),
    ] {
        assert!(direct(&v, "9"));
    }
    assert!(!direct(&json!({"guild_id":"1","content":"anyone?"}), "9"));
}
#[test]
fn preserve_and_unwrap_cowboys() {
    let art = "       /\\\n      /  \\\n     |    |";
    for input in [
        art.to_string(),
        format!("\n\n{art}\n\n"),
        format!("```ascii\n{art}\n```"),
        format!("```\n{art}\n```"),
    ] {
        assert_eq!(normalize_ascii(&input), art);
    }
}
const SPECIALS: [(&str, &str, &str); 2] = [
    (
        "dank",
        "Generate a single creative portmanteau or variation that includes 'dank' anywhere in the word (beginning, middle, or end) and is contextually relevant to the recent conversation. Use the conversation context to make your variation more specific and less repetitive. Examples: dankalicious, danktacular, danktastic, superdank, megadank, dankified, radankulous. Respond with only the word, nothing else.",
        "Generate a contextually relevant variation of 'dank' based on this conversation.",
    ),
    (
        "usa",
        "Generate a unique ASCII art cowboy that is contextually relevant to the conversation. Make it creative and varied each time. Include elements like a hat, boots, maybe a lasso or horse. Keep each line short enough to fit on a single line on Discord mobile (maximum 35 characters per line). Use the conversation context to make the cowboy relevant to what's being discussed. Respond with only the ASCII art, nothing else.",
        "Generate a contextually relevant ASCII art cowboy based on this conversation.",
    ),
];

pub fn nonce(key: &str) -> String {
    use sha2::{Digest, Sha256};
    if key.len() <= 25 {
        key.to_owned()
    } else {
        format!("{:x}", Sha256::digest(key))[..25].to_string()
    }
}
