use super::*;
use reqwest::Method;

impl Bot {
    pub async fn chat(&self, id: &str, ch: &str, v: &Value) -> Result<()> {
        let name = s(&v["author"], "username");
        let text = s(v, "content");
        let replied = s(&v["referenced_message"]["author"], "id") == self.discord.id;
        let trigger = format!("[msg {id}] [now] {name}: {text}\n→ reply to this");
        self.record(id, ch, name, text).await?;
        if !s(v, "guild_id").is_empty()
            && !text.to_lowercase().contains("samebot")
            && !text.contains(&format!("<@{}>", self.discord.id))
            && !replied
        {
            return Ok(());
        }
        let future = self.turn(id, ch, &trigger, v);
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
            if end < rest.len() {
                if let Some(i) = rest[..end].rfind(char::is_whitespace).filter(|i| *i > 0) {
                    end = i;
                }
            }
            let chunk = &rest[..end];
            let nonce = format!("{id}-{index}");
            let post=self.discord.api(Method::POST,&format!("/channels/{ch}/messages"),json!({"content":chunk,"allowed_mentions":{"parse":[]},"nonce":nonce,"enforce_nonce":true})).await?;
            self.record(s(&post, "id"), ch, "samebot", chunk).await?;
            rest = rest[end..].trim_start();
            index += 1;
        }
        Ok(())
    }
    async fn turn(&self, id: &str, ch: &str, trigger: &str, _v: &Value) -> Result<String> {
        let history:Vec<String>=sqlx::query_scalar("select author||': '||body from (select * from samebot.chat where channel=$1 and id<>$2 order by seq desc limit 40) t order by seq").bind(ch).bind(id).fetch_all(&self.db).await?;
        let mut items = vec![
            json!({"role":"developer","content":include_str!("persona.md")}),
            json!({"role":"user","content":format!("{}\n{}",history.join("\n"),trigger)}),
        ];
        let mut prev: Option<(String, usize)> = None;
        for _ in 0..8 {
            let req = json!({"input":items,"max_output_tokens":4096,"tools":[{"type":"function","name":"react","description":"React to the triggering message","parameters":{"type":"object","properties":{"emoji":{"type":"string"}},"required":["emoji"],"additionalProperties":false},"strict":true}]});
            let r = self
                .response(
                    ch,
                    id,
                    req,
                    prev.as_ref().map(|(p, i)| (p.as_str(), &items[*i..])),
                )
                .await?;
            let output = r["output"].as_array().context("missing output")?;
            items.extend(output.clone());
            let start = items.len();
            for call in output.iter().filter(|c| c["type"] == "function_call") {
                let args: Value = serde_json::from_str(s(call, "arguments"))?;
                ensure!(call["name"] == "react");
                self.discord
                    .api(
                        Method::PUT,
                        &format!(
                            "/channels/{ch}/messages/{id}/reactions/{}/@me",
                            s(&args, "emoji")
                        ),
                        Value::Null,
                    )
                    .await?;
                items.push(json!({"type":"function_call_output","call_id":call["call_id"],"output":"done"}));
            }
            if items.len() == start {
                return Ok(model::text(&r));
            }
            prev = Some((s(&r, "id").into(), start));
        }
        anyhow::bail!("turn limit")
    }
}
