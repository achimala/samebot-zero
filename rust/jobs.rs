use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::Method;
#[derive(Clone, Copy, sqlx::Type)]
#[sqlx(type_name = "text", rename_all = "lowercase")]
enum JobState {
    Queued,
    Starting,
    Running,
    Publishing,
    Blocked,
    Done,
    Failed,
    Review,
    Feedback,
    Merged,
}
struct Job {
    id: String,
    channel: String,
    thread: String,
    task: String,
    status: JobState,
    branch: Option<String>,
    run_id: Option<String>,
    pr: Option<i32>,
    sha: Option<String>,
    session: Option<String>,
    scheduled: bool,
}
impl Bot {
    pub fn is_owner(&self, user: &str) -> bool {
        !user.is_empty() && owner_digest(user) == self.owner_digest
    }
    // A dedicated review thread owns one PR. Never infer a target from user text.
    pub async fn review_pr(&self, ch: &str) -> Result<Option<i32>> {
        Ok(sqlx::query_scalar!(r#"select pr as "pr!" from samebot.jobs where thread=$1 and thread<>channel
            and pr is not null and branch is not null and status not in ('merged','superseded') order by created desc limit 1"#,ch).fetch_optional(&self.db).await?)
    }

    async fn revise(&self, ch: &str, pr: i32, feedback: &str) -> Result<Value> {
        ensure!(!feedback.trim().is_empty(), "missing feedback");
        let task = format!(
            "Revise the existing PR #{pr} checkout. Keep the other changes intact. Owner feedback: {feedback}"
        );
        // Claim the review once, preserving its PR number, branch identity and approved base SHA.
        let updated = sqlx::query!(
            "update samebot.jobs set status='queued',session=null,run_id=null,
            task=$3,branch='samebot/'||id,updated=now() where thread=$1 and pr=$2
            and status in ('review','feedback','blocked','failed') and branch is not null",
            ch,
            pr,
            clip(&task, 8000)
        )
        .execute(&self.db)
        .await?;
        Ok(if updated.rows_affected() == 1 {
            json!({"status":"queued","revising_pr":pr})
        } else {
            json!("This PR is already being updated or no longer available for revision.")
        })
    }

    pub async fn handle_feedback(&self, id: &str, ch: &str, v: &Value) -> Result<bool> {
        if !self.is_owner(s(&v["author"], "id")) {
            return Ok(false);
        }
        let pr:Option<i32> = sqlx::query_scalar!(r#"select pr as "pr!" from samebot.jobs where thread=$1
            and status='feedback' and pr is not null and updated>now()-interval '30 minutes' order by updated desc limit 1"#,ch).fetch_optional(&self.db).await?;
        let Some(pr) = pr else { return Ok(false) };
        let _ = self.react(ch, id, "👀").await;
        let actor = s(&v["author"], "id");
        if self.personal_run(ch, actor).await? {
            let outcome = self
                .propose(
                    id,
                    ch,
                    actor,
                    &contract::Fix {
                        task: s(v, "content").into(),
                        issue: None,
                    },
                )
                .await?;
            return self
                .say(id, ch, outcome.as_str().context("confirmation")?)
                .await
                .map(|_| true);
        }
        self.revise(ch, pr, s(v, "content")).await?;
        self.say(id, ch, &format!("i'll update PR #{pr} here."))
            .await?;
        Ok(true)
    }

    pub async fn start_fix(
        &self,
        id: &str,
        contract::ChannelId(ch): contract::ChannelId<'_>,
        contract::UserId(actor): contract::UserId<'_>,
        args: &contract::Fix,
    ) -> Result<Value> {
        // A follow-up before the first PR exists mustn't start another paid job.
        if sqlx::query_scalar!(r#"select exists(select from samebot.jobs where thread=$1
            and thread<>channel and branch is not null and status in ('queued','starting','running','publishing')) as "value!""#,ch).fetch_one(&self.db).await? {
            return Ok(json!("A job is already running here. Request changes in this thread when the PR is ready."));
        }
        if self.personal_run(ch, actor).await? {
            return self.propose(id, ch, actor, args).await;
        }
        let task = args.task.trim();
        if let Some(pr) = self.review_pr(ch).await? {
            return self.revise(ch, pr, task).await;
        }
        let request = match args.issue {
            None => {
                ensure!(!task.is_empty(), "missing task");
                task.to_owned()
            }
            Some(issue) => {
                ensure!(issue > 0, "invalid issue");
                let info = self.gh(&format!("issues/{issue}"), Value::Null).await?;
                format!(
                    "Fix #{issue}: {}\n{}\n{task}",
                    s(&info, "title"),
                    clip(s(&info, "body"), 5000)
                )
            }
        };
        let thread = self
            .once(
                &format!("thread-{id}"),
                self.discord.api(
                    Method::POST,
                    &format!("/channels/{ch}/messages/{id}/threads"),
                    json!({"name":format!("fix: {}",clip(&request.replace('\n'," "),70))}),
                ),
            )
            .await
            .unwrap_or_default();
        let target = thread["id"].as_str().unwrap_or(ch);
        self.enqueue(id, ch, target, &request, true).await?;
        Ok(json!({"status":"queued","thread":target}))
    }

    pub async fn enqueue(
        &self,
        id: &str,
        ch: &str,
        thread: &str,
        task: &str,
        code: bool,
    ) -> Result<()> {
        let inserted = sqlx::query!(
            "insert into samebot.jobs(id,channel,thread,task,status,branch,scheduled)
            values($1,$2,$3,$4,'queued',$5,$6) on conflict do nothing",
            id,
            ch,
            thread,
            clip(task, 8000),
            code.then_some("main"),
            self.origin == Origin::Scheduled
        )
        .execute(&self.db)
        .await?;
        ensure!(inserted.rows_affected() == 1, "message already has a job");
        Ok(())
    }
    pub async fn status(&self, ch: &str) -> Result<Value> {
        let jobs:Vec<Value>=sqlx::query_scalar!(r#"select jsonb_build_object('task',left(task,160),'status',status,'pr',pr,'thread',thread) as "value!" from samebot.jobs where channel=$1 or thread=$1 order by created desc limit 5"#,ch).fetch_all(&self.db).await?;
        Ok(json!(jobs))
    }
    fn agents(&self, method: Method, path: &str) -> Result<reqwest::RequestBuilder> {
        let (base, key) = if self.test {
            (required("FAKECORD_URL")?, "fakecord".into())
        } else {
            ("https://api.openai.com".into(), required("OPENAI_API_KEY")?)
        };
        Ok(self
            .http
            .request(method, format!("{base}/v1/agents/sessions{path}"))
            .bearer_auth(key)
            .header("OpenAI-Beta", "agents=v1"))
    }
    async fn agent_get(&self, path: &str) -> Result<Value> {
        Ok(self
            .agents(Method::GET, path)?
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?)
    }
    async fn start_job(&self, row: &Job) -> Result<()> {
        let id: &str = &row.id;
        let task: &str = &row.task;
        let code = row.branch.is_some();
        let run = row.run_id.as_deref();
        let mut cap: i32 = if code {
            env_or("SELF_FIX_BUDGET_CENTS", "1500").parse()?
        } else {
            200
        };
        if run.is_none() {
            let remaining = self.check_budget(row.scheduled).await?;
            if row.scheduled {
                cap = cap.min((remaining * 100.) as i32);
                ensure!(cap > 0, "insufficient automation budget");
            }
        }
        let mut env = json!({"type":"openai_hosted","network":{"access":"disabled"},"container_size":"small"});
        let mut parent = None;
        let mut agent = json!({"model":"gpt-6.3-astra","tools":[{"type":"web_search"}],"instructions":"Research the question. Return a concise answer with citations. Write requested files to /workspace/outputs."});
        if code {
            let sha = if let Some(pr) = row.pr {
                let sha: &str = row.sha.as_deref().context("missing revision")?;
                self.checked_pull(pr, id, sha).await?;
                sha.to_owned()
            } else {
                let head = self.gh("git/ref/heads/main", Value::Null).await?;
                head["object"]["sha"]
                    .as_str()
                    .context("missing main SHA")?
                    .to_owned()
            };
            let archive = self
                .gh_request(Method::GET, &format!("tarball/{sha}"))?
                .send()
                .await?
                .error_for_status()?
                .bytes()
                .await?;
            ensure!(
                archive.len() < 6_000_000,
                "repo too large for inline transfer"
            );
            parent = Some(sha);
            if let Some(run) = run {
                let (client, cap) = self.claude_client(run).await?;
                let session = client.start(archive.to_vec(), task, cap).await?;
                return self.running(id, &session, parent).await;
            }
            let logs = self.logs().await?;
            env = json!({"type":"openai_hosted","network":{"access":"enabled"},"container_size":"large","files":[
 {"type":"inline","path":"/workspace/source.tgz","data":STANDARD.encode(archive)},
 {"type":"inline","path":"/workspace/logs.json","data":STANDARD.encode(logs.to_string())}]});
            agent = json!({"model":"gpt-6.3-astra","instructions":include_str!("job.md")});
        }
        let body = json!({
            "environment":env, "agent":agent, "input":task,
            "spend_control":{"limit":cap}, "metadata":{"samebot_job":id}
        });
        let session = self
            .agents(Method::POST, "")?
            .json(&body)
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        let session_id = session["id"].as_str().context("missing session id")?;
        self.running(id, session_id, parent).await
    }
    async fn running(&self, id: &str, session_id: &str, parent: Option<String>) -> Result<()> {
        sqlx::query!(
            "update samebot.jobs set status='running',session=$2,sha=$3,updated=now() where id=$1",
            id,
            session_id,
            parent
        )
        .execute(&self.db)
        .await?;
        Ok(())
    }
    async fn finish_job(
        &self,
        row: &Job,
        session: &str,
        claude: Option<&claude::Client>,
    ) -> Result<()> {
        let id: &str = &row.id;
        let ch: &str = &row.thread;
        let code = row.branch.is_some();
        const OUTPUTS: [&str; 3] = ["before.mp4", "after.mp4", "change.json"];
        // Hosted artifacts can become visible a few seconds after the session goes idle.
        let path = format!("/{session}/artifacts");
        let list = || async {
            match claude {
                Some(c) => c.artifacts(session).await,
                None => self.agent_get(&path).await,
            }
        };
        let mut files = list().await?;
        for _ in 0..if code { 6 } else { 2 } {
            let listed = files["data"].as_array().context("missing artifact list")?;
            let ready = if code {
                OUTPUTS.iter().all(|name| {
                    listed
                        .iter()
                        .any(|item| s(item, "path") == format!("/workspace/outputs/{name}"))
                })
            } else {
                !listed.is_empty()
            };
            if ready {
                break;
            }
            tokio::time::sleep(Duration::from_millis(if self.test { 10 } else { 2000 })).await;
            files = list().await?;
        }
        let listed = files["data"].as_array().context("missing artifact list")?;
        let mut evidence = std::collections::HashMap::new();
        let mut change = None;
        let items = if code {
            listed.as_slice()
        } else {
            &listed[..listed.len().min(8)]
        };
        for item in items {
            let path = s(item, "path");
            let name = if code {
                let Some(name) = path.strip_prefix("/workspace/outputs/") else {
                    continue;
                };
                if !OUTPUTS.contains(&name) && name != "diagram.png" {
                    continue;
                }
                name
            } else {
                path.rsplit('/').next().unwrap_or("")
            };
            let request = match claude {
                Some(c) => c.download(s(item, "id")),
                None => self.agents(
                    Method::GET,
                    &format!("/{session}/artifacts/{}/content", s(item, "id")),
                )?,
            };
            let mut response = request.send().await?.error_for_status()?;
            let mut data = Vec::new();
            while let Some(chunk) = response.chunk().await? {
                ensure!(data.len() + chunk.len() <= 8_000_000, "artifact too large");
                data.extend_from_slice(&chunk);
            }
            let bytes = data;
            if !code {
                self.discord.file(ch, name, bytes.to_vec(), "").await?;
            } else if name == "change.json" {
                change = Some(serde_json::from_slice::<Value>(&bytes)?);
            } else {
                if name == "diagram.png" {
                    ensure!(
                        image::guess_format(&bytes)? == image::ImageFormat::Png,
                        "expected a PNG diagram"
                    );
                } else {
                    ensure!(
                        bytes.get(4..8) == Some(b"ftyp"),
                        "expected an MP4 recording"
                    );
                }
                evidence.insert(name, bytes);
            }
        }
        ensure!(
            claude.is_none() || change.is_some(),
            "Claude stopped without a verified patch"
        );
        if let Some(mut change) = change {
            // Artifact listing order is arbitrary. Validate the pair before posting either.
            let mut links = Vec::new();
            let before = evidence
                .remove("before.mp4")
                .context("missing before clip")?;
            let after = evidence.remove("after.mp4").context("missing after clip")?;
            let mut uploads = vec![
                ("Before", "before.mp4", before),
                ("After", "after.mp4", after),
            ];
            if let Some(diagram) = evidence.remove("diagram.png") {
                uploads.push(("Diagram", "diagram.png", diagram));
            }
            for (label, name, bytes) in uploads {
                let message = self
                    .discord
                    .file(ch, name, bytes, &format!("**{label}** · Fakecord"))
                    .await?;
                links.push(format!(
                    "[{label}](https://discord.com/channels/{}/{ch}/{})",
                    self.guild,
                    s(&message, "id")
                ));
            }
            change["summary"] = json!(format!(
                "{}\n\nFakecord recordings in Discord · {}",
                s(&change, "summary"),
                links.join(" · ")
            ));
            let pull = self
                .publish(
                    id,
                    row.sha.as_deref().context("missing revision")?,
                    row.pr,
                    &change,
                )
                .await?;
            self.track_pull(id, ch, &pull).await?;
        } else {
            let items = self.agent_get(&format!("/{session}/items")).await?;
            let last = items["data"]
                .as_array()
                .context("missing job items")?
                .iter()
                .find(|v| v["role"] == "assistant" && v["phase"] != "commentary")
                .context("no final result")?;
            self.say(
                &format!("j{id}"),
                ch,
                &model::text(std::slice::from_ref(last)),
            )
            .await?;
            self.set_job(
                id,
                if code {
                    JobState::Blocked
                } else {
                    JobState::Done
                },
            )
            .await?;
        }
        Ok(())
    }
    async fn set_job(&self, id: &str, state: JobState) -> Result<()> {
        sqlx::query!(
            "update samebot.jobs set status=$2,updated=now() where id=$1",
            id,
            state as JobState
        )
        .execute(&self.db)
        .await?;
        Ok(())
    }
    async fn advance(&self, row: &Job) -> Result<()> {
        let id: &str = &row.id;
        match row.status {
            JobState::Queued => {
                self.set_job(id, JobState::Starting).await?;
                self.start_job(row).await?;
                let thread: &str = &row.thread;
                if thread != row.channel {
                    let revision = row.sha.as_deref().unwrap_or("new");
                    let _ = self
                        .say(
                            &format!("started-{id}-{revision}"),
                            thread,
                            "started the coding session. i'll post the recordings and PR here.",
                        )
                        .await;
                }
                Ok(())
            }
            JobState::Running => {
                let session: &str = row
                    .session
                    .as_deref()
                    .context("running job without session")?;
                if let Some(run) = row.run_id.as_deref() {
                    let (client, _) = self.claude_client(run).await?;
                    let info = match client.poll(session).await {
                        Ok(info) => info,
                        Err(e)
                            if e.downcast_ref::<reqwest::Error>().is_some_and(|e| {
                                e.status()
                                    .is_none_or(|s| s.is_server_error() || s.as_u16() == 429)
                            }) =>
                        {
                            return Ok(());
                        }
                        Err(e) => return Err(e),
                    };
                    if matches!(s(&info, "status"), "running" | "starting" | "rescheduling") {
                        return Ok(());
                    }
                    let price = &info["usage"]["list_cost"];
                    let cost = s(price, "amount")
                        .parse::<i32>()
                        .ok()
                        .filter(|n| *n >= 0 && price["currency"] == "USD");
                    sqlx::query!(
                        "update samebot.coding_runs set state='finished',cost=$2 where id=$1",
                        run,
                        cost
                    )
                    .execute(&self.db)
                    .await?;
                    ensure!(info["status"] == "idle", "Claude job stopped");
                    self.set_job(id, JobState::Publishing).await?;
                    let result = self.finish_job(row, session, Some(&client)).await;
                    client.archive(session).await;
                    return result;
                }
                let info = match self.agent_get(&format!("/{session}")).await {
                    Ok(v) => v,
                    Err(e) => {
                        log(40, "poll failed", json!({"error":e.to_string()}));
                        return Ok(());
                    }
                };
                if info["status"] == "in_progress" {
                    return Ok(());
                }
                let cost = info["spend_control"]["consumed"]
                    .as_f64()
                    .context("missing agent spend")?
                    / 100.;
                sqlx::query!("insert into samebot.usage(id,channel,model,tokens,usd,scheduled) values($1,$2,'agents',$3,$4,$5) on conflict do nothing",session,&row.channel,&info["usage"],cost,row.scheduled).execute(&self.db).await?;
                ensure!(info["status"] == "idle", "job ended: {}", info["status"]);
                self.set_job(id, JobState::Publishing).await?;
                self.finish_job(row, session, None).await
            }
            JobState::Starting | JobState::Publishing => {
                anyhow::bail!("interrupted while starting or publishing, check before retrying")
            }
            JobState::Done
            | JobState::Failed
            | JobState::Blocked
            | JobState::Review
            | JobState::Feedback
            | JobState::Merged => Ok(()),
        }
    }
    pub async fn jobs(self) {
        loop {
            match sqlx::query_as!(Job,r#"select id,channel,thread,task,status as "status!: JobState",branch,run_id,pr,sha,session,scheduled from samebot.jobs
                where status in ('queued','starting','running','publishing') order by created"#).fetch_all(&self.db).await {
                Ok(rows) => {
                    for row in rows {
                        if let Err(e) = self.advance(&row).await {
                            let id: &str = &row.id;
                            log(50, "job failed", json!({"id":id,"error":e.to_string()}));
                            let _ = sqlx::query!("update samebot.jobs set status='failed',updated=now() where id=$1 and status<>'review'",id).execute(&self.db).await;
                            let _ = self
                                .say(
                                    &format!("e{id}"),
                                    &row.thread,
                                    "job stopped. check the run and any open PR before retrying.",
                                )
                                .await;
                        }
                    }
                }
                Err(e) => log(50, "job queue unavailable", json!({"error":e.to_string()})),
            }
            tokio::time::sleep(Duration::from_millis(if self.test { 200 } else { 5000 })).await;
        }
    }
}
