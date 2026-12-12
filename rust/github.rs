//! Only this module can publish code. Hosted sessions receive a checkout and return files.
use super::*;
use reqwest::Method;
use sqlx::Row;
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
    pub async fn gh(&self, path: &str, data: Value) -> Result<Value> {
        let req = if data.is_null() {
            self.gh_request(Method::GET, path)?
        } else {
            self.gh_request(Method::POST, path)?.json(&data)
        };
        Ok(req.send().await?.error_for_status()?.json().await?)
    }
    pub async fn issue(&self, title: &str, description: &str) -> Result<Value> {
        ensure!(!title.trim().is_empty(), "empty title");
        let issue = self
            .gh(
                "issues",
                json!({"title":clip(title,150),"body":clip(description,6000)}),
            )
            .await?;
        Ok(issue["html_url"].clone())
    }
    pub async fn checked_pull(&self, pr: i32, id: &str, sha: &str) -> Result<Value> {
        let pull = self.gh(&format!("pulls/{pr}"), Value::Null).await?;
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
    ) -> Result<Value> {
        let revision = self
            .gh(
                "git/commits",
                json!({"message":title,"tree":tree,"parents":[parent]}),
            )
            .await?;
        let sha = s(&revision, "sha");
        self.gh(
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
        change: &Value,
    ) -> Result<Value> {
        let entries = change["files"].as_array().context("missing files")?;
        ensure!(
            !entries.is_empty() && entries.len() <= 100,
            "invalid file count"
        );
        let mut files = vec![];
        for file in entries {
            let path = s(file, "path");
            ensure!(safe_path(path), "unsafe path");
            let mut entry = json!({"path":path,"mode":"100644","type":"blob"});
            if file["delete"] == true {
                entry["sha"] = Value::Null
            } else {
                entry["content"] = json!(file["content"].as_str().context("expected text")?);
            }
            files.push(entry);
        }
        let base = self
            .gh(&format!("git/commits/{parent}"), Value::Null)
            .await?;
        let tree = self
            .gh(
                "git/trees",
                json!({"base_tree":base["tree"]["sha"],"tree":files}),
            )
            .await?;
        if let Some(pr) = pr {
            self.checked_pull(pr, id, parent).await?;
            let revision = self
                .gh(
                    "git/commits",
                    json!({"message":s(change,"title"),"tree":tree["sha"],"parents":[parent]}),
                )
                .await?;
            let sha = revision["sha"].as_str().context("missing revision")?;
            self.gh_request(Method::PATCH, &format!("git/refs/heads/samebot/{id}"))?
                .json(&json!({"sha":sha,"force":false}))
                .send()
                .await?
                .error_for_status()?;
            // Only track our commit, even if the branch moved again during publication.
            let mut pull = self.checked_pull(pr, id, sha).await?;
            if let Err(err) = self
                .gh_request(Method::PATCH, &format!("pulls/{pr}"))?
                .json(&json!({"body":change["summary"],"title":clip(s(change,"title"),150)}))
                .send()
                .await
                .and_then(|r| r.error_for_status())
            {
                log(
                    40,
                    "PR description update failed",
                    json!({"error":err.to_string()}),
                );
            }
            pull["title"] = change["title"].clone();
            pull["body"] = change["summary"].clone();
            return Ok(pull);
        }
        self.branch_pr(
            &format!("samebot/{id}"),
            &clip(s(change, "title"), 150),
            s(&tree, "sha"),
            parent,
            s(change, "summary"),
        )
        .await
    }
    async fn revert(&self, pr: i32, sha: &str) -> Result<Option<Value>> {
        let main = self.gh("git/ref/heads/main", Value::Null).await?;
        if main["object"]["sha"] != sha {
            return Ok(None);
        }
        let pull = self.gh(&format!("pulls/{pr}"), Value::Null).await?;
        let label = format!("{} (#{pr})", s(&pull, "title"));
        let commit = self.gh(&format!("git/commits/{sha}"), Value::Null).await?;
        let parent = commit["parents"][0]["sha"]
            .as_str()
            .context("missing parent")?;
        let original = self
            .gh(&format!("git/commits/{parent}"), Value::Null)
            .await?;
        self.branch_pr(
            &format!("samebot/revert-{}", clip(sha, 7)),
            &format!("Revert {label}"),
            original["tree"]["sha"].as_str().context("missing tree")?,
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
        Ok(message["id"]
            .as_str()
            .context("missing control message")?
            .to_owned())
    }
    async fn retire(&self, ch: &str, message: Option<&str>, pr: i32, merged: bool) {
        if let Some(id) = message {
            let _ = self
                .discord
                .api(
                    Method::PATCH,
                    &format!("/channels/{ch}/messages/{id}"),
                    json!({"components":buttons(pr,merged,None,true)}),
                )
                .await;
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
        let pending = sqlx::query(
            "select pr,thread,sha from samebot.jobs where status='merged' and pr is not null and sha is not null
             and review_message is not null and deployed_message is null order by updated"
        ).fetch_all(&self.db).await;
        let Ok(pending) = pending else {
            log(40, "could not read pending deployments", json!({}));
            return;
        };
        for row in pending {
            let pr: i32 = row.get("pr");
            let ch: &str = row.get("thread");
            let sha: &str = row.get("sha");
            if let Err(err) = self.announce_fix(ch, pr, sha, &head).await {
                log(
                    40,
                    "could not announce deployment",
                    json!({"pr":pr,"error":err.to_string()}),
                );
            }
        }
    }

    async fn announce_fix(&self, ch: &str, pr: i32, sha: &str, head: &str) -> Result<()> {
        if sha != head {
            let comparison = self
                .gh(&format!("compare/{sha}...{head}"), Value::Null)
                .await?;
            if !matches!(s(&comparison, "status"), "ahead" | "identical") {
                return Ok(());
            }
        }
        let content = format!(
            "back on `{}` with #{pr}. if it's worse, revert it:",
            clip(head, 7)
        );
        let message = self.controls(ch, pr, &content, true, None).await?;
        sqlx::query(
            "update samebot.jobs set deployed_message=$1,updated=now() where pr=$2 and sha=$3",
        )
        .bind(message)
        .bind(pr)
        .bind(sha)
        .execute(&self.db)
        .await?;
        Ok(())
    }

    pub async fn ship(&self, ch: &str, interaction: &Value) -> Result<String> {
        let button = s(&interaction["data"], "custom_id");
        let author = &interaction["member"]["user"];
        let actor = s(author, "id");
        if !self.is_owner(actor) {
            if button.starts_with("selffix:changes:") && self.can_review(ch, actor).await? {
                return Ok("Describe your revision in this thread. Confirm the new Claude budget when prompted.".into());
            }
            return Ok("only the owner can ship changes".into());
        }
        let mut parts = button.split(':').skip(1);
        let action = parts.next().context("action")?;
        let pr: i32 = parts.next().context("pr")?.parse()?;
        let job = sqlx::query("select * from samebot.jobs where pr=$1 and thread=$2")
            .bind(pr)
            .bind(ch)
            .fetch_one(&self.db)
            .await?;
        let sha: &str = job.try_get("sha")?;
        let review = job
            .get::<Option<&str>, _>("review_message")
            .or_else(|| interaction["message"]["id"].as_str());
        if action == "revert" && job.get::<&str, _>("status") == "merged" {
            let Some(pull) = self.revert(pr, sha).await? else {
                return Ok(format!(
                    "main has moved on since {}. For a new review, ask in the main channel: `samebot open a PR to revert #{pr} ({sha}) while keeping later changes`.",
                    clip(sha, 7)
                ));
            };
            self.track_pull(&format!("revert-{}", clip(sha, 7)), ch, &pull)
                .await?;
            self.retire(ch, job.get("deployed_message"), pr, true).await;
            return Ok("opened a revert for review".into());
        }
        if job.get::<&str, _>("status") != "review" {
            return Ok(format!("#{pr} is no longer awaiting review."));
        }
        let expected = job
            .get::<Option<&str>, _>("branch")
            .filter(|branch| branch.starts_with("samebot/"))
            .map(|_| sha);
        if parts.next() != expected {
            return Ok("this review is stale. use the latest controls.".into());
        }
        let pull = self.gh(&format!("pulls/{pr}"), Value::Null).await?;
        if !matches_review(&pull, job.get("id"), sha) {
            return Ok("this review is stale. check the current branch on GitHub.".into());
        }
        if action == "changes" {
            if job.get::<Option<String>, _>("branch").is_none() {
                return Ok("review revert changes on GitHub".into());
            }
            sqlx::query("update samebot.jobs set status='feedback',review_message=$2,updated=now() where pr=$1")
                .bind(pr)
                .bind(review)
                .execute(&self.db)
                .await?;
            return Ok(format!(
                "reply here with the changes you want. your next message here goes to the job working on #{pr}."
            ));
        }
        ensure!(action == "merge", "unexpected button");
        let checks = self
            .gh(
                &format!("commits/{sha}/check-runs?per_page=100"),
                Value::Null,
            )
            .await?;
        let status = self
            .gh(&format!("commits/{sha}/status"), Value::Null)
            .await?;
        let runs = checks["check_runs"].as_array().context("checks")?;
        let statuses = status["statuses"].as_array().context("statuses")?;
        let (reason, lines) = check_report(runs, statuses);
        if reason.is_some() || !can_merge(&checks, &status, runs, statuses) {
            let lines = lines
                .iter()
                .map(|l| format!("\n-# {l}"))
                .collect::<String>();
            let reason = reason.unwrap_or("a complete, successful ci run is required");
            return Ok(format!(
                "waiting for passing CI on this revision. {reason}.{lines}"
            ));
        }
        let merged: Value = self
            .gh_request(Method::PUT, &format!("pulls/{pr}/merge"))?
            .json(&json!({"sha":sha,"merge_method":"squash","commit_title":format!("{} (#{pr})",s(&pull,"title"))}))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        ensure!(merged["merged"] == true, "merge declined");
        let merged_sha = merged["sha"].as_str().context("merge SHA")?;
        sqlx::query("update samebot.jobs set status='merged',sha=$2,review_message=$3,updated=now() where pr=$1")
            .bind(pr)
            .bind(merged_sha)
            .bind(review)
            .execute(&self.db)
            .await?;
        self.retire(ch, review, pr, false).await;
        let text = format!(
            "{} merged #{pr} as `{}` (checks: {} passed). render is deploying it; i'll say here when i'm back.",
            s(author, "username"),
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
    pub async fn track_pull(&self, id: &str, ch: &str, pull: &Value) -> Result<()> {
        let pr = i32::try_from(pull["number"].as_i64().context("PR number")?)?;
        let previous = sqlx::query(
            "insert into samebot.jobs(id,channel,thread,task,status,pr,sha)
             values($1,$2,$2,$3,'review',$4,$5)
             on conflict(id) do update set status='review',pr=$4,sha=$5,updated=now()
             returning branch,review_message",
        )
        .bind(id)
        .bind(ch)
        .bind(s(pull, "title"))
        .bind(pr)
        .bind(s(&pull["head"], "sha"))
        .fetch_one(&self.db)
        .await?;
        let revision = previous
            .get::<Option<&str>, _>("branch")
            .filter(|b| b.starts_with("samebot/"))
            .map(|_| s(&pull["head"], "sha"));
        let text = format!(
            "**{}** · [#{pr}](<{}>)\n{}",
            discord::truncate(s(pull, "title"), 150),
            s(pull, "html_url"),
            discord::truncate(s(pull, "body"), 1500)
        );
        let message = self.controls(ch, pr, &text, false, revision).await?;
        sqlx::query("update samebot.jobs set review_message=$1 where id=$2")
            .bind(message)
            .bind(id)
            .execute(&self.db)
            .await?;
        self.retire(ch, previous.get("review_message"), pr, false)
            .await;
        Ok(())
    }
}

fn buttons(pr: i32, merged: bool, revision: Option<&str>, disabled: bool) -> Value {
    let suffix = revision.map(|sha| format!(":{sha}")).unwrap_or_default();
    let button = |action: &str, label: &str, style: i32| {
        json!({
            "type":2,"custom_id":format!("selffix:{action}:{pr}{suffix}"),
            "label":label,"style":style,"disabled":disabled
        })
    };
    let controls = if merged {
        vec![button("revert", "Revert", 4)]
    } else {
        vec![
            button("merge", "Merge", 3),
            button("changes", "Request changes", 2),
        ]
    };
    json!([{"type":1,"components":controls}])
}

fn matches_review(pull: &Value, id: &str, sha: &str) -> bool {
    pull["head"]["sha"] == sha
        && pull["head"]["repo"]["full_name"] == REPO
        && pull["base"]["ref"] == "main"
        && pull["head"]["ref"] == format!("samebot/{id}")
        && pull["state"] == "open"
        && pull["merged"] != true
}

// Summarize all reported checks like the original client. Shipping additionally
// requires the named CI run, complete results, and explicit success on every run.
fn check_report(runs: &[Value], statuses: &[Value]) -> (Option<&'static str>, Vec<String>) {
    let mut lines = vec![];
    let mut failed = false;
    let mut pending = false;
    for run in runs {
        let state = if run["status"] == "completed" {
            let conclusion = s(run, "conclusion");
            failed |= !matches!(conclusion, "success" | "neutral" | "skipped");
            conclusion
        } else {
            pending = true;
            s(run, "status")
        };
        lines.push(format!("{}: {state}", s(run, "name")));
    }
    let mut seen = std::collections::HashSet::new();
    for status in statuses {
        let name = s(status, "context");
        if seen.insert(name) {
            let state = s(status, "state");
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
fn can_merge(checks: &Value, status: &Value, runs: &[Value], statuses: &[Value]) -> bool {
    runs.iter().any(|r| r["name"] == "ci")
        && runs
            .iter()
            .all(|r| r["status"] == "completed" && r["conclusion"] == "success")
        && checks["total_count"] == runs.len()
        && (statuses.is_empty() || status["state"] == "success")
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
    let run = |status: &str, conclusion: Value| json!({"name":"ci","status":status,"conclusion":conclusion});
    let status = |state: &str| json!({"context":"render","state":state});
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
    let approved = |count: usize, run: Value| {
        can_merge(
            &json!({"total_count":count}),
            &json!({"state":"success"}),
            &[run],
            &[status("success")],
        )
    };
    assert!(!approved(1, skipped));
    assert!(!approved(2, success.clone()));
    assert!(approved(1, success));
}

#[test]
fn accepts_only_the_exact_review_branch_and_commit() {
    let pull = json!({"base":{"ref":"main"},"head":{"ref":"samebot/fix","sha":"x","repo":{"full_name":REPO}},"state":"open","merged":false});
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
