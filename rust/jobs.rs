use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::Method;
#[derive(Clone, Copy, Debug, PartialEq, Eq, sqlx::Type)]
#[sqlx(type_name = "text", rename_all = "lowercase")]
pub enum JobState {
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
    Superseded,
}
// SQL rows include columns for every phase. Validate a snapshot before any paid work.
struct JobRow {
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
enum Work<'a> {
    Research,
    Fix {
        run: Option<&'a str>,
        revision: Option<(i32, &'a str)>,
    },
    Poll {
        session: &'a str,
        run: Option<&'a str>,
    },
}
impl JobRow {
    fn work(&self) -> Result<Work<'_>> {
        let run = self.run_id.as_deref();
        let sha = self.sha.as_deref();
        match (self.status, self.session.as_deref()) {
            (JobState::Queued, None) if self.branch.is_some() => {
                let revision = match self.pr {
                    Some(pr) => Some((pr, sha.context("missing revision")?)),
                    None => None,
                };
                Ok(Work::Fix { run, revision })
            }
            (JobState::Queued, None) if run.is_none() && self.pr.is_none() => Ok(Work::Research),
            (JobState::Running, Some(session)) if !session.is_empty() => {
                ensure!(
                    self.branch.is_some() == sha.is_some() && (run.is_none() || sha.is_some()),
                    "invalid job checkout"
                );
                Ok(Work::Poll { session, run })
            }
            (JobState::Starting | JobState::Publishing, _) => {
                anyhow::bail!("interrupted while starting or publishing, check before retrying")
            }
            _ => anyhow::bail!("invalid active job"),
        }
    }
}

#[derive(Deserialize)]
pub struct Artifact {
    pub id: String,
    pub path: String,
}
#[derive(Deserialize)]
struct Session {
    status: AgentState,
    usage: Value,
    spend_control: Option<Spend>,
}
#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum AgentState {
    InProgress,
    Idle,
    #[serde(other)]
    Stopped,
}
#[derive(Deserialize)]
struct Spend {
    consumed: f64,
}

// Only retry transient reads. Bad credentials and malformed responses require intervention.
fn poll_result<T>(result: Result<T>) -> Result<Option<T>> {
    match result {
        Err(e)
            if e.downcast_ref::<reqwest::Error>().is_some_and(|e| {
                e.is_timeout()
                    || e.is_connect()
                    || e.is_body()
                    || e.status()
                        .is_some_and(|s| s.is_server_error() || s.as_u16() == 429)
            }) =>
        {
            log(Log::PollFailed, json!({"error":reason(&e)}));
            Ok(None)
        }
        other => other.map(Some),
    }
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

    pub async fn handle_feedback(&self, id: &str, ch: &str, v: &wire::Message) -> Result<bool> {
        if !self.is_owner(v.author.id.as_str()) {
            return Ok(false);
        }
        let pr:Option<i32> = sqlx::query_scalar!(r#"select pr as "pr!" from samebot.jobs where thread=$1
            and status='feedback' and pr is not null and updated>now()-interval '30 minutes' order by updated desc limit 1"#,ch).fetch_optional(&self.db).await?;
        let Some(pr) = pr else { return Ok(false) };
        optional(Log::ReactionFailed, self.react(ch, id, "👀").await);
        let actor = v.author.id.as_str();
        if self.personal_run(ch, actor).await? {
            let outcome = self
                .propose(
                    id,
                    ch,
                    actor,
                    &contract::Fix {
                        task: v.content.as_str().into(),
                        issue: None,
                    },
                )
                .await?;
            return self
                .say(id, ch, outcome.as_str().context("confirmation")?)
                .await
                .map(|_| true);
        }
        self.revise(ch, pr, v.content.as_str()).await?;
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
                let info: github::Issue = self.gh(&format!("issues/{issue}"), Value::Null).await?;
                format!(
                    "Fix #{issue}: {}\n{}\n{task}",
                    info.title,
                    clip(info.body.as_deref().unwrap_or_default(), 5000)
                )
            }
        };
        let thread = match self
            .once(&format!("thread-{id}"), self.fix_thread(id, ch, &request))
            .await
        {
            Ok(thread) => Some(wire::Id::deserialize(thread)?.id),
            Err(e) if e.is::<store::Unconfirmed>() => return Err(e),
            Err(e) => {
                log(Log::ThreadCreationFailed, json!({"error":reason(&e)}));
                None
            }
        };
        let target = thread.as_deref().unwrap_or(ch);
        self.enqueue(id, ch, Some(target), &request).await?;
        Ok(json!({"status":"queued","thread":target}))
    }

    // Approval can happen after a restart. Only Discord snowflakes can anchor a thread.
    pub async fn fix_thread(&self, id: &str, ch: &str, task: &str) -> Result<Value> {
        let name = format!("fix: {}", clip(&task.replace('\n', " "), 70));
        let (path, body) = if tools::snowflake(id) {
            (
                format!("/channels/{ch}/messages/{id}/threads"),
                json!({"name":name}),
            )
        } else {
            (
                format!("/channels/{ch}/threads"),
                json!({"name":name,"type":11}),
            )
        };
        self.discord.api(Method::POST, &path, body).await
    }

    pub async fn enqueue(
        &self,
        id: &str,
        ch: &str,
        fix_thread: Option<&str>,
        task: &str,
    ) -> Result<()> {
        let inserted = sqlx::query!(
            "insert into samebot.jobs(id,channel,thread,task,status,branch,scheduled)
            values($1,$2,$3,$4,'queued',$5,$6) on conflict do nothing",
            id,
            ch,
            fix_thread.unwrap_or(ch),
            clip(task, 8000),
            fix_thread.map(|_| "main"),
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
    async fn agent_get<T: serde::de::DeserializeOwned>(&self, path: &str) -> Result<T> {
        Ok(self
            .agents(Method::GET, path)?
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?)
    }
    async fn start_fix_session(
        &self,
        row: &JobRow,
        run: Option<&str>,
        revision: Option<(i32, &str)>,
    ) -> Result<()> {
        let id = &row.id;
        let task = &row.task;
        let sha = if let Some((pr, sha)) = revision {
            self.checked_pull(pr, id, sha).await?;
            sha.to_owned()
        } else {
            self.gh::<github::Reference>("git/ref/heads/main", Value::Null)
                .await?
                .object
                .sha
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

        if let Some(run) = run {
            let (client, cap) = self.claude_client(run).await?;
            let session = client.start(archive.to_vec(), task, cap).await?;
            return self.running(id, &session, Some(sha)).await;
        }
        let logs = self.logs().await?;
        let env = json!({"type":"openai_hosted","network":{"access":"enabled"},"container_size":"large","files":[
 {"type":"inline","path":"/workspace/source.tgz","data":STANDARD.encode(archive)},
 {"type":"inline","path":"/workspace/logs.json","data":STANDARD.encode(logs.to_string())}]});
        let agent = json!({"model":"gpt-6.3-astra","instructions":include_str!("job.md")});
        self.start_agent(
            row,
            Some(sha),
            env,
            agent,
            env_or("SELF_FIX_BUDGET_CENTS", "1500").parse()?,
        )
        .await
    }
    async fn start_agent(
        &self,
        row: &JobRow,
        parent: Option<String>,
        env: Value,
        agent: Value,
        mut cap: i32,
    ) -> Result<()> {
        let id = &row.id;
        let task = &row.task;
        let remaining = self.check_budget(row.scheduled).await?;
        if row.scheduled {
            cap = cap.min((remaining * 100.) as i32);
            ensure!(cap > 0, "insufficient automation budget");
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
            .json::<wire::Id>()
            .await?;
        let session_id = session.id.as_str();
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
        row: &JobRow,
        session: &str,
        claude: Option<&claude::Client>,
    ) -> Result<()> {
        let id: &str = &row.id;
        let ch: &str = &row.thread;
        let code = row.sha.is_some();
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
            let listed = &files.data;
            let ready = if code {
                OUTPUTS.iter().all(|name| {
                    listed
                        .iter()
                        .any(|item| item.path.as_str() == format!("/workspace/outputs/{name}"))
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
        let listed = &files.data;
        let mut evidence = std::collections::HashMap::new();
        let mut change = None;
        let items = if code {
            listed.as_slice()
        } else {
            &listed[..listed.len().min(8)]
        };
        for item in items {
            let path = item.path.as_str();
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
                Some(c) => c.download(&item.id),
                None => self.agents(
                    Method::GET,
                    &format!("/{session}/artifacts/{}/content", item.id),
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
                change = Some(serde_json::from_slice::<github::Change>(&bytes)?);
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
        if let (Some(mut change), Some(sha)) = (change, row.sha.as_deref()) {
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
                    wire::Id::deserialize(message)?.id
                ));
            }
            change.summary = format!(
                "{}\n\nFakecord recordings in Discord · {}",
                change.summary,
                links.join(" · ")
            );
            let pull = self.publish(id, sha, row.pr, &change).await?;
            self.track_pull(id, ch, &pull).await?;
        } else {
            let items: Page<model::Item> = self.agent_get(&format!("/{session}/items")).await?;
            let last = items
                .data
                .iter()
                .find(|v| v.final_message())
                .context("no final result")?;
            self.say(&format!("j{id}"), ch, &last.text()).await?;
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
    async fn advance(&self, row: &JobRow) -> Result<()> {
        let id: &str = &row.id;
        match row.work()? {
            Work::Research => {
                self.set_job(id, JobState::Starting).await?;
                let env = json!({"type":"openai_hosted","network":{"access":"disabled"},"container_size":"small"});
                let agent = json!({"model":"gpt-6.3-astra","tools":[{"type":"web_search"}],"instructions":"Research the question. Return a concise answer with citations. Write requested files to /workspace/outputs."});
                self.start_agent(row, None, env, agent, 200).await
            }
            Work::Fix { run, revision } => {
                self.set_job(id, JobState::Starting).await?;
                self.start_fix_session(row, run, revision).await?;
                let thread: &str = &row.thread;
                if thread != row.channel {
                    let revision = row.sha.as_deref().unwrap_or("new");
                    optional(
                        Log::JobNotificationFailed,
                        self.say(
                            &format!("started-{id}-{revision}"),
                            thread,
                            "started the coding session. i'll post the recordings and PR here.",
                        )
                        .await,
                    );
                }
                Ok(())
            }
            Work::Poll { session, run } => {
                if let Some(run) = run {
                    let (client, _) = self.claude_client(run).await?;
                    let Some(info) = poll_result(client.poll(session).await)? else {
                        return Ok(());
                    };
                    if info.status.active() {
                        return Ok(());
                    }
                    let cost = info.cents();
                    if cost.is_none() {
                        log(
                            Log::PollFailed,
                            json!({"id":id,"error":"Claude spend unavailable, retaining reservation"}),
                        );
                    }
                    sqlx::query!(
                        "update samebot.coding_runs set state='finished',cost=$2 where id=$1",
                        run,
                        cost
                    )
                    .execute(&self.db)
                    .await?;
                    ensure!(info.status == claude::State::Idle, "Claude job stopped");
                    self.set_job(id, JobState::Publishing).await?;
                    let result = self.finish_job(row, session, Some(&client)).await;
                    client.archive(session).await;
                    return result;
                }
                let Some(info) =
                    poll_result(self.agent_get::<Session>(&format!("/{session}")).await)?
                else {
                    return Ok(());
                };
                if info.status == AgentState::InProgress {
                    return Ok(());
                }
                let cost = info.spend_control.context("missing agent spend")?.consumed / 100.;
                sqlx::query!("insert into samebot.usage(id,channel,model,tokens,usd,scheduled) values($1,$2,'agents',$3,$4,$5) on conflict do nothing",session,&row.channel,&info.usage,cost,row.scheduled).execute(&self.db).await?;
                ensure!(info.status == AgentState::Idle, "job stopped");
                self.set_job(id, JobState::Publishing).await?;
                self.finish_job(row, session, None).await
            }
        }
    }
    pub async fn jobs(self) {
        loop {
            match sqlx::query_as!(JobRow,r#"select id,channel,thread,task,status as "status!: JobState",branch,run_id,pr,sha,session,scheduled from samebot.jobs
                where status in ('queued','starting','running','publishing') order by created"#).fetch_all(&self.db).await {
                Ok(rows) => {
                    for row in rows {
                        if let Err(e) = self.advance(&row).await {
                            let id: &str = &row.id;
                            log(Log::JobFailed, json!({"id":id,"error":e.to_string()}));
                            let changed = optional(Log::JobStateWriteFailed,sqlx::query!("update samebot.jobs set status='failed',updated=now() where id=$1 and status<>'review'",id).execute(&self.db).await);
                            let text = if changed.is_some_and(|r| r.rows_affected()==0) {
                                "PR is open, but posting review controls failed. Check GitHub."
                            } else {
                                "job stopped. check the run and any open PR before retrying."
                            };
                            optional(Log::JobNotificationFailed,self.say(&format!("e{id}"), &row.thread, text).await);
                        }
                    }
                }
                Err(e) => log(Log::JobQueueUnavailable, json!({"error":e.to_string()})),
            }
            tokio::time::sleep(Duration::from_millis(if self.test { 200 } else { 5000 })).await;
        }
    }
}
