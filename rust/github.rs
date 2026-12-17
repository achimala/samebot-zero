//! Only this module can publish code. Hosted sessions receive a checkout and return files.
use super::*;
use reqwest::Method;

#[derive(Deserialize)]
pub struct Change {
    title: String,
    pub summary: String,
    files: Vec<File>,
}
#[derive(Deserialize)]
struct File {
    path: String,
    #[serde(default)]
    delete: bool,
    content: Option<String>,
}
#[derive(Deserialize)]
pub struct Issue {
    pub title: String,
    pub body: Option<String>,
}
#[derive(Deserialize)]
pub struct Revision {
    pub sha: String,
}
#[derive(Deserialize)]
pub struct Reference {
    pub object: Revision,
}
#[derive(Deserialize)]
struct Commit {
    tree: Revision,
    #[serde(default)]
    parents: Vec<Revision>,
}
#[derive(Deserialize)]
pub struct Pull {
    number: i32,
    title: String,
    body: Option<String>,
    html_url: String,
    head: Head,
    base: Base,
    state: String,
    merged: bool,
}
#[derive(Deserialize)]
struct Head {
    sha: String,
    repo: Option<Repo>,
    r#ref: String,
}
#[derive(Deserialize)]
struct Repo {
    full_name: String,
}
#[derive(Deserialize)]
struct Base {
    r#ref: String,
}
#[derive(Deserialize)]
struct Checks {
    total_count: usize,
    check_runs: Vec<Run>,
}
#[derive(Deserialize, Clone)]
struct Run {
    status: String,
    conclusion: Option<String>,
    name: String,
}
#[derive(Deserialize)]
struct Statuses {
    state: String,
    statuses: Vec<Status>,
}
#[derive(Deserialize)]
struct Status {
    context: String,
    state: String,
}

const REPO: &str = "achimala/samebot-zero";
impl Bot {
    pub fn gh_request(&self, method: Method, path: &str) -> Result<reqwest::RequestBuilder> {
        let base = if self.test {
            format!("{}/github", required("FAKECORD_URL")?)
        } else {
            "https://api.github.com".into()
        };
        Ok(self
            .http
            .request(method, format!("{base}/repos/{REPO}/{path}"))
            .header("User-Agent", "samebot")
            .bearer_auth(required("GITHUB_TOKEN")?))
    }
    pub async fn gh<T: serde::de::DeserializeOwned>(&self, path: &str, data: Value) -> Result<T> {
        let req = if data.is_null() {
            self.gh_request(Method::GET, path)?
        } else {
            self.gh_request(Method::POST, path)?.json(&data)
        };
        Ok(req.send().await?.error_for_status()?.json().await?)
    }
    pub async fn issue(&self, title: &str, description: &str) -> Result<Value> {
        ensure!(!title.trim().is_empty(), "empty title");
        #[derive(Deserialize)]
        struct Created {
            html_url: String,
        }
        let issue: Created = self
            .gh(
                "issues",
                json!({"title":clip(title,150),"body":clip(description,6000)}),
            )
            .await?;
        Ok(issue.html_url.into())
    }
    pub async fn checked_pull(&self, pr: i32, id: &str, sha: &str) -> Result<Pull> {
        let pull: Pull = self.gh(&format!("pulls/{pr}"), Value::Null).await?;
        ensure!(
            matches_review(&pull, id, sha),
            "PR changed, review on GitHub"
        );
        Ok(pull)
    }
    async fn branch_pr(
        &self,
        branch: &str,
        title: &str,
        tree: &str,
        parent: &str,
        summary: &str,
    ) -> Result<Pull> {
        let revision: Revision = self
            .gh(
                "git/commits",
                json!({"message":title,"tree":tree,"parents":[parent]}),
            )
            .await?;
        let sha = revision.sha;
        self.gh::<serde::de::IgnoredAny>(
            "git/refs",
            json!({"ref":format!("refs/heads/{branch}"),"sha":sha}),
        )
        .await?;
        self.gh(
            "pulls",
            json!({"title":title,"base":"main","head":branch,"body":summary}),
        )
        .await
    }
    pub async fn publish(
        &self,
        id: &str,
        parent: &str,
        pr: Option<i32>,
        change: &Change,
    ) -> Result<Pull> {
        let entries = &change.files;
        ensure!(
            !entries.is_empty() && entries.len() <= 100,
            "invalid file count"
        );
        let mut files = vec![];
        for file in entries {
            let path = &file.path;
            ensure!(safe_path(path), "unsafe path");
            let mut entry = json!({"path":path,"mode":"100644","type":"blob"});
            if file.delete {
                entry["sha"] = Value::Null
            } else {
                entry["content"] = json!(file.content.as_deref().context("expected text")?);
            }
            files.push(entry);
        }
        let base: Commit = self
            .gh(&format!("git/commits/{parent}"), Value::Null)
            .await?;
        let tree: Revision = self
            .gh("git/trees", json!({"base_tree":base.tree.sha,"tree":files}))
            .await?;
        if let Some(pr) = pr {
            self.checked_pull(pr, id, parent).await?;
            let revision: Revision = self
                .gh(
                    "git/commits",
                    json!({"message":&change.title,"tree":tree.sha,"parents":[parent]}),
                )
                .await?;
            let sha = revision.sha.as_str();
            self.gh_request(Method::PATCH, &format!("git/refs/heads/samebot/{id}"))?
                .json(&json!({"sha":sha,"force":false}))
                .send()
                .await?
                .error_for_status()?;
            // GitHub can still show the parent in the PR immediately after a fast-forward.
            // Only bridge that exact transition, confirmed by the live branch ref.
            let mut pull: Pull = self.gh(&format!("pulls/{pr}"), Value::Null).await?;
            if matches_review(&pull, id, parent) {
                let head: Reference = self
                    .gh(&format!("git/ref/heads/samebot/{id}"), Value::Null)
                    .await?;
                pull.head.sha = head.object.sha;
            }
            ensure!(
                matches_review(&pull, id, sha),
                "PR changed after updating the branch, review on GitHub"
            );
            if let Err(err) = self
                .gh_request(Method::PATCH, &format!("pulls/{pr}"))?
                .json(&json!({"body":change.summary,"title":clip(&change.title,150)}))
                .send()
                .await
                .and_then(|r| r.error_for_status())
            {
                log(
                    Log::PrDescriptionUpdateFailed,
                    json!({"error":err.to_string()}),
                );
            }
            pull.title.clone_from(&change.title);
            pull.body = Some(change.summary.clone());
            return Ok(pull);
        }
        self.branch_pr(
            &format!("samebot/{id}"),
            &clip(&change.title, 150),
            &tree.sha,
            parent,
            &change.summary,
        )
        .await
    }
    async fn revert(&self, pr: i32, sha: &str) -> Result<Option<Pull>> {
        let main: Reference = self.gh("git/ref/heads/main", Value::Null).await?;
        if main.object.sha != sha {
            return Ok(None);
        }
        let pull: Pull = self.gh(&format!("pulls/{pr}"), Value::Null).await?;
        let label = format!("{} (#{pr})", pull.title);
        let commit: Commit = self.gh(&format!("git/commits/{sha}"), Value::Null).await?;
        let parent = &commit.parents.first().context("missing parent")?.sha;
        let original: Commit = self
            .gh(&format!("git/commits/{parent}"), Value::Null)
            .await?;
        self.branch_pr(
            &format!("samebot/revert-{}", clip(sha, 7)),
            &format!("Revert {label}"),
            &original.tree.sha,
            sha,
            &format!("Reverts {sha} ({label}), from the Revert button in Discord."),
        )
        .await
        .map(Some)
    }
    async fn controls(
        &self,
        ch: &str,
        pr: i32,
        content: &str,
        merged: bool,
        revision: Option<&str>,
    ) -> Result<String> {
        let nonce = chat::nonce(&format!("controls-{pr}-{merged}-{revision:?}"));
        let message = self
            .discord
            .api(
                Method::POST,
                &format!("/channels/{ch}/messages"),
                json!({
                    "content":content, "components":buttons(pr,merged,revision,false),
                    "allowed_mentions":{"parse":[]}, "nonce":nonce, "enforce_nonce":true,
                }),
            )
            .await?;
        Ok(wire::Id::deserialize(message)?.id)
    }
    async fn retire(&self, ch: &str, message: Option<&str>, pr: i32, merged: bool) {
        if let Some(id) = message {
            optional(
                Log::RetiringReviewControlsFailed,
                self.discord
                    .api(
                        Method::PATCH,
                        &format!("/channels/{ch}/messages/{id}"),
                        json!({"components":buttons(pr,merged,None,true)}),
                    )
                    .await,
            );
        }
    }

    pub async fn announce_deploy(&self) {
        let Ok(head) = required("RENDER_GIT_COMMIT") else {
            return;
        };
        if head.len() != 40 || !head.bytes().all(|b| b.is_ascii_hexdigit()) {
            return;
        }
        // Only announce tracked merges created with this protocol, never replay old history.
        let pending = sqlx::query!(r#"select pr as "pr!",thread,sha as "sha!" from samebot.jobs where status='merged' and pr is not null and sha is not null
             and review_message is not null and deployed_message is null order by updated"#).fetch_all(&self.db).await;
        let Ok(pending) = pending else {
            log(Log::ReadDeploymentsFailed, json!({}));
            return;
        };
        for row in pending {
            let pr: i32 = row.pr;
            let ch: &str = &row.thread;
            let sha: &str = &row.sha;
            if let Err(err) = self.announce_fix(ch, pr, sha, &head).await {
                log(
                    Log::AnnounceDeployFailed,
                    json!({"pr":pr,"error":err.to_string()}),
                );
            }
        }
    }

    async fn announce_fix(&self, ch: &str, pr: i32, sha: &str, head: &str) -> Result<()> {
        if sha != head {
            #[derive(Deserialize)]
            struct Comparison {
                status: String,
            }
            let comparison: Comparison = self
                .gh(&format!("compare/{sha}...{head}"), Value::Null)
                .await?;
            if !matches!(comparison.status.as_str(), "ahead" | "identical") {
                return Ok(());
            }
        }
        let content = format!(
            "back on `{}` with #{pr}. if it's worse, revert it:",
            clip(head, 7)
        );
        let message = self.controls(ch, pr, &content, true, None).await?;
        sqlx::query!(
            "update samebot.jobs set deployed_message=$1,updated=now() where pr=$2 and sha=$3",
            message,
            pr,
            sha
        )
        .execute(&self.db)
        .await?;
        Ok(())
    }

    pub async fn ship(&self, ch: &str, interaction: &wire::Interaction) -> Result<String> {
        let mut parts = interaction
            .data
            .custom_id
            .strip_prefix("selffix:")
            .context("invalid review control")?
            .split(':');
        let action = parts.next().context("action")?;
        let pr: i32 = parts.next().context("pr")?.parse()?;
        let revision = parts.next();
        ensure!(parts.next().is_none(), "invalid review control");
        let author = interaction.actor()?;
        let actor = author.id.as_str();
        if !self.is_owner(actor) {
            if action == CHANGES && self.can_review(ch, actor).await? {
                return Ok("Describe your revision in this thread. Confirm the new Claude budget when prompted.".into());
            }
            return Ok("only the owner can ship changes".into());
        }
        let job = sqlx::query!(r#"select id,sha,status as "status!: jobs::JobState",branch,review_message,deployed_message from samebot.jobs where pr=$1 and thread=$2"#,pr,ch)
            .fetch_one(&self.db)
            .await?;
        let sha: &str = job.sha.as_deref().context("missing sha")?;
        let review = job
            .review_message
            .as_deref()
            .or_else(|| interaction.message.as_ref().map(|m| m.id.as_str()));
        if action == REVERT && job.status == jobs::JobState::Merged {
            let Some(pull) = self.revert(pr, sha).await? else {
                return Ok(format!(
                    "main has moved on since {}. For a new review, ask in the main channel: `samebot open a PR to revert #{pr} ({sha}) while keeping later changes`.",
                    clip(sha, 7)
                ));
            };
            self.track_pull(&format!("revert-{}", clip(sha, 7)), ch, &pull)
                .await?;
            self.retire(ch, job.deployed_message.as_deref(), pr, true)
                .await;
            return Ok("opened a revert for review".into());
        }
        if job.status != jobs::JobState::Review {
            return Ok(format!("#{pr} is no longer awaiting review."));
        }
        let expected = job
            .branch
            .as_deref()
            .filter(|branch| branch.starts_with("samebot/"))
            .map(|_| sha);
        if revision != expected {
            return Ok("this review is stale. use the latest controls.".into());
        }
        let pull: Pull = self.gh(&format!("pulls/{pr}"), Value::Null).await?;
        if !matches_review(&pull, &job.id, sha) {
            return Ok("this review is stale. check the current branch on GitHub.".into());
        }
        if action == CHANGES {
            if job.branch.is_none() {
                return Ok("review revert changes on GitHub".into());
            }
            sqlx::query!("update samebot.jobs set status='feedback',review_message=$2,updated=now() where pr=$1",pr,review)
                .execute(&self.db)
                .await?;
            return Ok(format!(
                "reply here with the changes you want. your next message here goes to the job working on #{pr}."
            ));
        }
        ensure!(action == MERGE, "unexpected button");
        let checks: Checks = self
            .gh(
                &format!("commits/{sha}/check-runs?per_page=100"),
                Value::Null,
            )
            .await?;
        let status: Statuses = self
            .gh(&format!("commits/{sha}/status"), Value::Null)
            .await?;
        let (reason, lines) = check_report(&checks.check_runs, &status.statuses);
        if reason.is_some() || !can_merge(&checks, &status) {
            let lines = lines
                .iter()
                .map(|l| format!("\n-# {l}"))
                .collect::<String>();
            let reason = reason.unwrap_or("a complete, successful ci run is required");
            return Ok(format!(
                "waiting for passing CI on this revision. {reason}.{lines}"
            ));
        }
        #[derive(Deserialize)]
        struct Merge {
            merged: bool,
            sha: String,
        }
        let merged: Merge = self
            .gh_request(Method::PUT, &format!("pulls/{pr}/merge"))?
            .json(&json!({"sha":sha,"merge_method":"squash","commit_title":format!("{} (#{pr})",pull.title)}))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        ensure!(merged.merged, "merge declined");
        let merged_sha = merged.sha.as_str();
        sqlx::query!("update samebot.jobs set status='merged',sha=$2,review_message=$3,updated=now() where pr=$1",pr,merged_sha,review)
            .execute(&self.db)
            .await?;
        self.retire(ch, review, pr, false).await;
        let text = format!(
            "{} merged #{pr} as `{}` (checks: {} passed). render is deploying it; i'll say here when i'm back.",
            author.username,
            clip(merged_sha, 7),
            lines.len()
        );
        self.discord
            .api(
                Method::POST,
                &format!("/channels/{ch}/messages"),
                json!({"content":text,"allowed_mentions":{"parse":[]}}),
            )
            .await?;
        Ok("deploy started".into())
    }
    pub async fn track_pull(&self, id: &str, ch: &str, pull: &Pull) -> Result<()> {
        let pr = pull.number;
        let previous = sqlx::query!(
            "insert into samebot.jobs(id,channel,thread,task,status,pr,sha)
             values($1,$2,$2,$3,'review',$4,$5)
             on conflict(id) do update set status='review',pr=$4,sha=$5,updated=now()
             returning branch,review_message",
            id,
            ch,
            &pull.title,
            pr,
            pull.head.sha.as_str()
        )
        .fetch_one(&self.db)
        .await?;
        let revision = previous
            .branch
            .as_deref()
            .filter(|b| b.starts_with("samebot/"))
            .map(|_| pull.head.sha.as_str());
        let text = format!(
            "**{}** · [#{pr}](<{}>)\n{}",
            discord::truncate(&pull.title, 150),
            pull.html_url,
            discord::truncate(pull.body.as_deref().unwrap_or_default(), 1500)
        );
        let message = self.controls(ch, pr, &text, false, revision).await?;
        sqlx::query!(
            "update samebot.jobs set review_message=$1 where id=$2",
            message,
            id
        )
        .execute(&self.db)
        .await?;
        self.retire(ch, previous.review_message.as_deref(), pr, false)
            .await;
        Ok(())
    }
}

const REVERT: &str = "revert";
const MERGE: &str = "merge";
const CHANGES: &str = "changes";

fn buttons(pr: i32, merged: bool, revision: Option<&str>, disabled: bool) -> Value {
    let suffix = revision.map(|sha| format!(":{sha}")).unwrap_or_default();
    let button = |action: &str, label: &str, style: i32| {
        json!({
            "type":2,"custom_id":format!("selffix:{action}:{pr}{suffix}"),
            "label":label,"style":style,"disabled":disabled
        })
    };
    let controls = if merged {
        vec![button(REVERT, "Revert", 4)]
    } else {
        vec![
            button(MERGE, "Merge", 3),
            button(CHANGES, "Request changes", 2),
        ]
    };
    json!([{"type":1,"components":controls}])
}

fn matches_review(pull: &Pull, id: &str, sha: &str) -> bool {
    pull.head.sha == sha
        && pull.head.repo.as_ref().is_some_and(|r| r.full_name == REPO)
        && pull.base.r#ref == "main"
        && pull.head.r#ref == format!("samebot/{id}")
        && pull.state == "open"
        && !pull.merged
}

// Summarize all reported checks like the original client. Shipping additionally
// requires the named CI run, complete results, and explicit success on every run.
fn check_report(runs: &[Run], statuses: &[Status]) -> (Option<&'static str>, Vec<String>) {
    let mut lines = vec![];
    let mut failed = false;
    let mut pending = false;
    for run in runs {
        let state = if run.status == "completed" {
            let conclusion = run.conclusion.as_deref().unwrap_or("unknown");
            failed |= !matches!(conclusion, "success" | "neutral" | "skipped");
            conclusion
        } else {
            pending = true;
            run.status.as_str()
        };
        lines.push(format!("{}: {state}", run.name));
    }
    let mut seen = std::collections::HashSet::new();
    for status in statuses {
        let name = &status.context;
        if seen.insert(name) {
            let state = status.state.as_str();
            pending |= state == "pending";
            failed |= !matches!(state, "pending" | "success");
            lines.push(format!("{name}: {state}"));
        }
    }
    let state = if failed {
        Some("its checks didn't pass")
    } else if pending {
        Some("its checks are still running")
    } else if lines.is_empty() {
        Some("no checks have run on it")
    } else {
        None
    };
    (state, lines)
}
fn can_merge(checks: &Checks, status: &Statuses) -> bool {
    let runs = &checks.check_runs;
    runs.iter().any(|r| r.name == "ci")
        && runs
            .iter()
            .all(|r| r.status == "completed" && r.conclusion.as_deref() == Some("success"))
        && checks.total_count == runs.len()
        && (status.statuses.is_empty() || status.state == "success")
}
fn safe_path(path: &str) -> bool {
    !path.starts_with('.')
        && path
            .split('/')
            .all(|p| !matches!(p, "" | ".." | "." | ".git"))
        && !path.contains(['\\', '\0'])
}
#[test]
fn check_paths() {
    assert!(safe_path("rust/chat.rs"));
    for p in ["/tmp/a", "../a", "a/../b", ".github/workflows/ci.yml"] {
        assert!(!safe_path(p))
    }
}

#[test]
fn summarize_checks_and_keep_shipping_strict() {
    let run = |status: &str, conclusion: Value| {
        Run::deserialize(json!({"name":"ci","status":status,"conclusion":conclusion})).unwrap()
    };
    let status = |state: &str| Status {
        context: "render".into(),
        state: state.into(),
    };
    let success = run("completed", json!("success"));
    let skipped = run("completed", json!("skipped"));
    assert_eq!(check_report(&[], &[]).0, Some("no checks have run on it"));
    assert_eq!(
        check_report(std::slice::from_ref(&success), &[]),
        (None, vec!["ci: success".into()])
    );
    assert_eq!(
        check_report(std::slice::from_ref(&skipped), &[status("success")]).0,
        None
    );
    assert_eq!(
        check_report(&[run("in_progress", Value::Null)], &[]).0,
        Some("its checks are still running")
    );
    assert_eq!(
        check_report(&[run("completed", json!("failure"))], &[]).0,
        Some("its checks didn't pass")
    );
    assert_eq!(
        check_report(&[], &[status("pending")]).0,
        Some("its checks are still running")
    );
    assert_eq!(
        check_report(&[], &[status("success"), status("failure")]),
        (None, vec!["render: success".into()])
    );
    let approved = |count, run| {
        can_merge(
            &Checks {
                total_count: count,
                check_runs: vec![run],
            },
            &Statuses {
                state: "success".into(),
                statuses: vec![status("success")],
            },
        )
    };
    assert!(!approved(1, skipped));
    assert!(!approved(2, success.clone()));
    assert!(approved(1, success));
}

#[test]
fn accepts_only_the_exact_review_branch_and_commit() {
    let pull = json!({"number":1,"title":"fix","html_url":"url","base":{"ref":"main"},"head":{"ref":"samebot/fix","sha":"x","repo":{"full_name":REPO}},"state":"open","merged":false});
    let matches_review = |p: &Value, id: &str, sha: &str| {
        self::matches_review(&Pull::deserialize(p).unwrap(), id, sha)
    };
    assert!(matches_review(&pull, "fix", "x"));
    assert!(!matches_review(&pull, "fix", "y"));
    assert!(!matches_review(&pull, "other", "x"));
    for (path, value) in [
        ("/head/ref", json!("feature/x")),
        ("/head/repo/full_name", json!("someone/fork")),
        ("/head/repo", Value::Null),
        ("/base/ref", json!("dev")),
        ("/state", json!("closed")),
        ("/merged", Value::Bool(true)),
    ] {
        let mut changed = pull.clone();
        *changed.pointer_mut(path).unwrap() = value;
        assert!(!matches_review(&changed, "fix", "x"), "{path}");
    }
}

#[test]
fn reject_incomplete_patch_before_posting_evidence() {
    let missing_path = json!({"title":"change","summary":"summary","files":[{"content":"text"}]});
    assert!(Change::deserialize(missing_path).is_err());
    let missing_title = json!({"summary":"summary","files":[{"path":"old","delete":true}]});
    assert!(Change::deserialize(missing_title).is_err());
}
