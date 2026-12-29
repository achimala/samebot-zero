use super::*;
use contract::{Caller, ChannelId, Schedule, Tool, UserId};
use reqwest::Method;

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Reply {
    pub content: String,
    pub attachments: Vec<String>,
}

impl Bot {
    fn private_trial(&self) -> bool {
        self.test && env_or("FAKECORD_PRIVATE", "") == "1"
    }
    pub async fn chat(&self, id: &str, ch: &str, mut message: wire::Message) -> Result<()> {
        self.fill_reply(ch, &mut message).await;
        let v = &message;
        if !input::regular(v) {
            return Ok(());
        }
        if !self.channels.lock().unwrap().contains_key(ch)
            && let Err(e) = self.backfill(ch, id).await
        {
            log(Log::BackfillFailed, json!({"error":e.to_string()}));
        }
        let label = self.channel_info(ch).await.label;
        let text = v.content.as_str();
        let reference = &v.referenced_message;
        let line = self.record_message(ch, v).await?;
        let trigger = format!(
            "{label}, current Pacific time {now}, messages since you last looked:\n{line}\n→ reply to this",
            now = self
                .clock()
                .with_timezone(&chrono_tz::America::Los_Angeles)
                .format("%A %Y-%m-%d %H:%M")
        );
        if let Err(e) = self.scrapbook_activity(ch, id).await {
            log(
                Log::ScrapbookDetectionFailed,
                json!({"error":e.to_string()}),
            );
        }
        if !v.guild_id.is_empty()
            && let Err(e) = self.special(ch, id, text).await
        {
            log(Log::SpecialResponseFailed, json!({"error":e.to_string()}));
        }
        if !direct(v, &self.discord.id) {
            // A dedicated code review is already a conversation with the requester.
            if reference.is_none()
                && self.review_pr(ch).await?.is_some()
                && self.can_review(ch, v.author.id.as_str()).await?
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
    // A wake has no incoming Discord message to type against or react to.
    pub async fn wake_turn(&self, id: &str, caller: Caller<'_>, trigger: &str) -> Result<()> {
        let ch = caller.channel.0;
        let (items, prev) = self.begin(id, ch, trigger, None).await?;
        if let Some((msg, requester)) = self.turn(id, caller, items, prev, None, vec![]).await? {
            self.deliver(id, ch, &msg.content, &msg.attachments, requester)
                .await?;
        }
        Ok(())
    }
    async fn run_chat(&self, id: &str, ch: &str, trigger: &str, v: &wire::Message) -> Result<()> {
        let caller = Caller {
            channel: ChannelId(ch),
            user: UserId(&v.author.id),
            guild: v.guild_id.as_str(),
        };
        // Skip renewals while the initial typing request is still in flight.
        let path = tokio::sync::Mutex::new(format!("/channels/{ch}/typing"));
        let typing = || async {
            if let Ok(path) = path.try_lock() {
                optional(
                    Log::TypingFailed,
                    self.discord.api(Method::POST, &path, Value::Null).await,
                );
            }
        };
        let period = Duration::from_secs(8);
        let mut timer = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut prompt = trigger.to_owned();
        let posts = posts::shared(v);
        // The ordinary reply preview may end before a link.
        for id in &posts {
            prompt.push_str(&format!("\nShared X post: https://x.com/i/status/{id}"));
        }
        let future = async {
            // Finish typing before any tool or reply can clear the indicator.
            let (initial, _) = tokio::join!(self.begin(id, ch, &prompt, Some(v)), typing());
            let (items, prev) = initial?;
            self.turn(id, caller, items, prev, Some(&v.content), posts)
                .await
        };
        tokio::pin!(future);
        let result = loop {
            tokio::select! {
                biased;
                result = &mut future => break result,
                _ = timer.tick() => typing().await,
            }
        };
        let outcome = match result {
            Ok(Some((msg, requester))) => {
                self.deliver(id, ch, &msg.content, &msg.attachments, requester)
                    .await
            }
            Ok(None) => Ok(()),
            Err(e) => Err(e),
        };
        if outcome.is_err() {
            optional(Log::ReactionFailed, self.react(ch, id, "⚠️").await);
        }
        outcome
    }
    pub async fn say(&self, id: &str, ch: &str, text: &str) -> Result<()> {
        self.deliver(id, ch, text, &[], None).await
    }
    async fn deliver(
        &self,
        id: &str,
        ch: &str,
        text: &str,
        paths: &[String],
        requester: Option<Caller<'_>>,
    ) -> Result<()> {
        self.deliver_with(
            id,
            ch,
            text,
            requester,
            (!paths.is_empty()).then(|| self.attachments(ch, paths)),
        )
        .await
    }
    pub async fn deliver_with(
        &self,
        id: &str,
        ch: &str,
        text: &str,
        requester: Option<Caller<'_>>,
        mut files: Option<impl Future<Output = Result<Vec<discord::File>>>>,
    ) -> Result<()> {
        let mut rest = text.trim();
        let mut index = 0;
        while !rest.is_empty() || files.is_some() {
            let chunk = discord::chunk_message(rest);
            let nonce = nonce(&format!("{id}-{index}"));
            let pending = files.take();
            let send = async {
                let payload = json!({
                    "content": chunk, "allowed_mentions": {"parse": []},
                    "nonce": nonce, "enforce_nonce": true
                });
                let path = format!("/channels/{ch}/messages");
                let files = match pending {
                    Some(task) => Some(task.await?),
                    None => None,
                };
                if let Some(caller) = requester {
                    self.discord.authorize_history(caller).await?;
                }
                if let Some(files) = files {
                    self.discord
                        .multipart(Method::POST, path, payload, files, "")
                        .await
                } else {
                    self.discord.api(Method::POST, &path, payload).await
                }
            };
            self.post_reply(ch, &format!("reply-{nonce}"), send).await?;
            rest = rest[chunk.len()..].trim_start();
            index += 1;
        }
        Ok(())
    }
    // The gateway ignores bot messages. Record the confirmed Discord response,
    // including when a retry recovers it from the action journal.
    async fn post_reply(
        &self,
        ch: &str,
        key: &str,
        send: impl Future<Output = Result<Value>>,
    ) -> Result<()> {
        let post = self.once(key, send).await?;
        self.record_message(ch, &serde_json::from_value(post)?)
            .await?;
        Ok(())
    }
    async fn begin(
        &self,
        id: &str,
        ch: &str,
        trigger: &str,
        v: Option<&wire::Message>,
    ) -> Result<(Vec<Value>, Option<String>)> {
        let preparing = std::time::Instant::now();
        // While running, the event's updated timestamp is its claim time.
        let row = sqlx::query!(
            r#"select (select items from samebot.turns where id=$1) as "saved?",
                    round(1000*extract(epoch from updated-created))::bigint as "queue_ms!"
             from samebot.events where id=$1"#,
            id
        )
        .fetch_one(&self.db)
        .await?;
        let queue_ms = row.queue_ms;
        if let Some(saved) = row.saved {
            return Ok((serde_json::from_value(saved)?, None));
        }
        let (mut items, review, computer) = tokio::try_join!(
            self.context(ch, id, trigger, v),
            self.review_pr(ch),
            self.computer(ch)
        )?;
        if let Some(pr) = review {
            items.insert(1,json!({"role":"developer","content":format!("This is the review thread for PR #{pr}. For requested changes, use start_fix with the feedback and issue=null to revise this PR in place. Do not file a new issue. For a question about capabilities explain how to request revisions.")}));
        }

        let age = v
            .and_then(|m| {
                m.timestamp
                    .as_deref()?
                    .parse::<chrono::DateTime<chrono::Utc>>()
                    .ok()
            })
            .map(|sent| (chrono::Utc::now() - sent).num_milliseconds());
        log(
            Log::ChatPrepared,
            json!({"id":id,"age_ms":age,"queue_ms":queue_ms,"prepare_ms":preparing.elapsed().as_millis()}),
        );
        let response = self.submit(id, ch, &mut items, None, computer, 0).await?;
        Ok((items, Some(response)))
    }
    async fn turn<'a>(
        &self,
        id: &str,
        caller: Caller<'a>,
        mut items: Vec<Value>,
        mut prev: Option<String>,
        request: Option<&str>,
        mut posts: Vec<u64>,
    ) -> Result<Option<(Reply, Option<Caller<'a>>)>> {
        let ch = caller.channel.0;
        let used = usize::from(prev.is_some());
        let denied = || {
            Some((
                Reply {
                    content: "i couldn't verify access to this conversation's history.".into(),
                    attachments: vec![],
                },
                None,
            ))
        };
        for step in used..=8 {
            let start = items.len();
            use model::Item;
            let output = model::turn_items(&items)?;
            // Count calls already answered, including a persisted turn after restart.
            let mut history_reads = 0;
            for item in output
                .iter()
                .rev()
                .skip_while(|item| !matches!(item, Item::FunctionCallOutput))
            {
                if let Item::FunctionCall {
                    name, arguments, ..
                } = item
                {
                    if contract::history_tool(name) {
                        history_reads += 1;
                    } else if name == "read_x_post"
                        && !posts.is_empty()
                        && let Ok(Tool::ReadXPost { url }) = Tool::decode(name, arguments)
                    {
                        posts::take_id(&mut posts, &url);
                    }
                }
            }
            let turn = model::next_turn(&output)?;
            // A recovered turn replays the full journal, including earlier
            // tool outputs. Check before executing or resending any of it.
            if history_reads > 0
                && (prev.is_none() || matches!(turn, model::Turn::Answer(_)))
                && self.discord.authorize_history(caller).await.is_err()
            {
                return Ok(denied());
            }
            let latest = match turn {
                model::Turn::Calls(items) => items,
                model::Turn::Answer(text) => {
                    let reply: Reply =
                        serde_json::from_str(&text).context("invalid Discord message")?;
                    ensure!(
                        !reply.content.trim().is_empty()
                            || !reply.attachments.is_empty()
                            || output.iter().any(|i| matches!(i, Item::FunctionCallOutput)),
                        "empty final answer"
                    );
                    return Ok(Some((reply, (history_reads > 0).then_some(caller))));
                }
                model::Turn::Resume => &[],
            };
            let mut silent = false;
            for item in latest {
                let Item::FunctionCall {
                    name,
                    call_id,
                    arguments,
                } = item
                else {
                    continue;
                };
                let tool = match Tool::decode(name, arguments) {
                    Ok(tool) => tool,
                    Err(_) => {
                        log(Log::ToolFailed, json!({"error":"invalid tool arguments"}));
                        items.push(json!({"type":"function_call_output","call_id":call_id,"output":"Invalid tool or arguments. Check the tool schema."}));
                        continue;
                    }
                };
                if (history_reads > 0 || self.private_trial())
                    && (!contract::research_tool(name)
                        || matches!(
                            tool,
                            Tool::BackgroundTask {
                                environment: contract::Environment::Network,
                                ..
                            }
                        ))
                {
                    items.push(json!({"type":"function_call_output","call_id":call_id,"output":"Unavailable during private research. Keep conversation data private."}));
                    continue;
                }
                // The agent interprets the request. Only the triggering user's
                // own words can supply the name, even on journal replay.
                if let Tool::BackgroundTask {
                    requested_model: Some(model),
                    ..
                } = &tool
                    && !request.is_some_and(|text| model.named_in(text))
                {
                    items.push(json!({"type":"function_call_output","call_id":call_id,"output":"The user did not name that model in this request. Use requested_model null for the default."}));
                    continue;
                }
                let action = self.tool(caller, id, call_id, &tool);
                let result = match &tool {
                    Tool::StaySilent {} => {
                        ensure!(self.origin == Origin::Scheduled, "unexpected silent turn");
                        silent = true;
                        continue;
                    }
                    Tool::History(_) | Tool::SearchHistory(_) | Tool::HistoryContext { .. } => {
                        history_reads += 1;
                        if self.origin == Origin::Scheduled {
                            Ok(json!("History is unavailable on scheduled turns."))
                        } else if history_reads > contract::QUICK_HISTORY_READS {
                            // Parallel calls can exhaust the allowance in a single response.
                            Ok(json!(
                                "Quick lookup allowance used. For more evidence, delegate a background_task with archive when available, otherwise private."
                            ))
                        } else {
                            if history_reads == contract::QUICK_HISTORY_READS {
                                log(Log::HistoryBudget, json!({}));
                            }
                            action.await
                        }
                    }
                    Tool::ReadXPost { url } => match posts::take_id(&mut posts, url) {
                        Some(id) => Ok(self.posts.read(id).await),
                        None => Ok(json!(
                            "Expected an unread X/Twitter status link shared in this message or its reply."
                        )),
                    },
                    Tool::ReadImages { .. }
                    | Tool::ReadLogs(_)
                    | Tool::SearchMemory { .. }
                    | Tool::JobStatus {}
                    | Tool::Schedule {
                        request: Schedule::List | Schedule::Usage,
                    } => action.await,
                    Tool::StartFix(_) => self.once(&format!("start-fix-{id}"), action).await,
                    Tool::GenerateMedia(_)
                    | Tool::React { .. }
                    | Tool::Remember { .. }
                    | Tool::FileIssue { .. }
                    | Tool::BackgroundTask { .. }
                    | Tool::CodingAccount {}
                    | Tool::Schedule { .. }
                    | Tool::Scrapbook { .. } => self.once(&format!("{id}-{call_id}"), action).await,
                };
                let output = match result {
                    Ok(value) if matches!(tool, Tool::ReadImages { .. }) || value.is_string() => {
                        value
                    }
                    Ok(value) => Value::String(value.to_string()),
                    Err(e) if e.is::<store::Unconfirmed>() => return Err(e),
                    Err(e) => {
                        let reason = reason(&e);
                        log(Log::ToolFailed, json!({"tool":name,"error":reason}));
                        format!("{name}: {reason}").into()
                    }
                };
                items
                    .push(json!({"type":"function_call_output","call_id":call_id,"output":output}));
            }
            if silent {
                return Ok(None);
            }
            ensure!(step < 8, "turn limit");
            let continuation = prev.as_deref().map(|p| (p, start));
            // A page or batch can outlive the access checked before a read.
            // Check again before sending retrieved content to the model.
            if history_reads > 0 && self.discord.authorize_history(caller).await.is_err() {
                return Ok(denied());
            }
            prev = Some(
                self.submit(
                    id,
                    ch,
                    &mut items,
                    continuation,
                    self.computer(ch).await?,
                    history_reads,
                )
                .await?,
            );
        }
        anyhow::bail!("turn limit")
    }

    async fn submit(
        &self,
        id: &str,
        ch: &str,
        items: &mut Vec<Value>,
        prev: Option<(&str, usize)>,
        computer: Value,
        reads: usize,
    ) -> Result<String> {
        let tools = if self.private_trial() || reads > 0 {
            self.tools.research(self.archived(ch), reads)
        } else {
            let mut tools = self.tools.definitions(
                ch == self.home,
                self.origin == Origin::Scheduled,
                self.archived(ch),
            );
            tools.push(computer);
            tools
        };
        let schema = contract::output_schema::<Reply>()?;
        let req = json!({
            "text": {"format": {"type":"json_schema","name":"discord_message","strict":true,"schema":schema}},
            "input": items, "include": ["reasoning.encrypted_content"],
            "max_output_tokens": 4096, "tools": tools
        });
        let r = self
            .response(ch, id, req, prev.map(|(p, start)| (p, &items[start..])))
            .await?;
        let output = r.output;
        let decoded = output
            .iter()
            .map(model::Item::deserialize)
            .collect::<Result<Vec<_>, _>>()?;
        if let Some(container) = decoded.iter().rev().find_map(model::Item::container) {
            sqlx::query!("insert into samebot.computers(channel,container) values($1,$2) on conflict(channel) do update set container=$2,used=now()",ch,container).execute(&self.db).await?;
        }
        items.extend(output);
        sqlx::query!("insert into samebot.turns values($1,$2) on conflict(id) do update set items=excluded.items",id,json!(items)).execute(&self.db).await?;
        Ok(r.id)
    }
}

fn direct(v: &wire::Message, bot: &str) -> bool {
    let text = v.content.as_str();
    v.guild_id.is_empty()
        || text.to_lowercase().contains("samebot")
        || text.contains(&format!("<@{bot}>"))
        || text.contains(&format!("<@!{bot}>"))
        || v.mentions.iter().any(|m| m.id == bot)
        || v.referenced_message
            .as_ref()
            .is_some_and(|m| m.author.id == bot)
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
            let send = async {
                let (_, context) = self.recent_context(ch, false).await?;
                let request = json!({"instructions":system,"input":[
                    {"role":"user","content":format!("Recent conversation context:\n{context}")},
                    {"role":"user","content":user}
                ],"max_output_tokens":1200});
                let result = model::text(&self.response(ch, id, request, None).await?.output)?;
                let mut post = json!({"allowed_mentions":{"parse":[],"replied_user":false},"content":result.trim()});
                if trigger == "usa" {
                    post["content"] = json!(format!("```\n{}\n```", normalize_ascii(&result)));
                    post["message_reference"] = json!({"message_id":id,"fail_if_not_exists":false});
                }
                self.discord
                    .api(Method::POST, &format!("/channels/{ch}/messages"), post)
                    .await
            };
            self.post_reply(ch, &format!("{trigger}-{id}"), send)
                .await?;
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
        json!({"guild_id":"1","mentions":[{"id":"9","username":"bot"}]}),
        json!({"guild_id":"1","content":"<@!9>"}),
        json!({"guild_id":"1","referenced_message":{"id":"4","channel_id":"2","content":"","author":{"id":"9","username":"bot"}}}),
    ] {
        assert!(direct(&input::tests::fixture(v), "9"));
    }
    assert!(!direct(
        &input::tests::fixture(json!({"guild_id":"1","content":"anyone?"})),
        "9"
    ));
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
    if key.len() <= 25 {
        key.to_owned()
    } else {
        sha256_hex(key)[..25].to_string()
    }
}
