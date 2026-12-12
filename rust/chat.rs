use super::*;
use reqwest::Method;

impl Bot {
    pub async fn chat(&self, id: &str, ch: &str, v: &Value) -> Result<()> {
        let name = s(&v["author"], "username");
        let text = s(v, "content");
        let replied = s(&v["referenced_message"]["author"], "id") == self.discord.id;
        let reference = &v["referenced_message"];
        let quote = if reference.is_object() {
            format!(
                "Reply to {}: {}\n",
                s(&reference["author"], "username"),
                clip(s(reference, "content"), 800)
            )
        } else {
            String::new()
        };
        let trigger = format!("{quote}[msg {id}] [now] {name}: {text}\n→ reply to this");
        self.record(id, ch, name, text).await?;
        if !s(v, "guild_id").is_empty()
            && !text.to_lowercase().contains("samebot")
            && !text.contains(&format!("<@{}>", self.discord.id))
            && !replied
        {
            // A dedicated code review is already a conversation with the requester.
            if !reference.is_object()
                && self.review_pr(ch).await?.is_some()
                && self.can_review(ch, s(&v["author"], "id")).await?
            {
                return self.run_chat(id, ch, &trigger, v).await;
            }
            let lower = text.to_lowercase();
            if lower.contains("dank") || lower.split_whitespace().any(|word| word == "usa") {
                let dank = lower.contains("dank");
                let instructions = if dank {
                    "Answer with a single contextually relevant portmanteau containing dank."
                } else {
                    "Draw a funny ASCII cowboy about this conversation. Only art, no fences, max 35 columns."
                };
                let mut answer = self
                    .simple(ch, id, instructions, &self.history(ch, "").await?)
                    .await?;
                if !dank {
                    answer = format!("```\n{answer}\n```")
                }
                return self.say(id, ch, &answer).await;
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
                self.say(id, ch, "couldn't finish that one.").await?;
                Err(e)
            }
        }
    }
    pub async fn say(&self, id: &str, ch: &str, text: &str) -> Result<()> {
        let mut rest = text.trim();
        let mut index = 0;
        while !rest.is_empty() {
            let mut end = rest.chars().take(1800).map(char::len_utf8).sum();
            if end < rest.len()
                && let Some(i) = rest[..end].rfind(char::is_whitespace).filter(|i| *i > 0)
            {
                end = i;
            }
            let chunk = &rest[..end];
            let nonce = format!("{id}-{index}");
            let post=self.once(&format!("reply-{nonce}"),self.discord.api(Method::POST,&format!("/channels/{ch}/messages"),json!({"content":chunk,"allowed_mentions":{"parse":[]},"nonce":nonce,"enforce_nonce":true}))).await?;
            self.record(s(&post, "id"), ch, "samebot", chunk).await?;
            rest = rest[end..].trim_start();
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
                return Ok(model::text(&json!({"output":[items.last()]})));
            }
            for call in calls.iter().rev() {
                let key = if call["name"] == "start_fix" {
                    format!("start-fix-{id}")
                } else {
                    format!("{id}-{}", s(call, "call_id"))
                };
                let output = match self.once(&key, self.tool(ch, id, v, call)).await {
                    Ok(value) => value.to_string(),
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
            let req = json!({"input":items,"include":["reasoning.encrypted_content"],"max_output_tokens":4096,"tools":crate::tools::definitions(ch==self.home)});
            let r = self
                .response(
                    ch,
                    id,
                    req,
                    prev.as_ref().map(|p| (p.as_str(), &items[start..])),
                )
                .await?;
            let output = r["output"].as_array().context("missing output")?;
            items.extend(output.clone());
            sqlx::query("insert into samebot.turns values($1,$2) on conflict(id) do update set items=excluded.items").bind(id).bind(json!(items)).execute(&self.db).await?;
            if !output.iter().any(|i| i["type"] == "function_call") {
                return Ok(model::text(&r));
            }
            prev = Some(s(&r, "id").into());
        }
        anyhow::bail!("turn limit")
    }
}
