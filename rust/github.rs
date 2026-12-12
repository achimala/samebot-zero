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
            pull["head"]["sha"] == sha
                && pull["head"]["repo"]["full_name"] == REPO
                && pull["base"]["ref"] == "main"
                && pull["head"]["ref"] == format!("samebot/{id}")
                && pull["state"] == "open",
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
            let pull = self.checked_pull(pr, id, sha).await?;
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
    async fn revert(&self, pr: i32, sha: &str) -> Result<Value> {
        let main = self.gh("git/ref/heads/main", Value::Null).await?;
        ensure!(
            main["object"]["sha"] == sha,
            "main has moved, manual revert required"
        );
        let commit = self.gh(&format!("git/commits/{sha}"), Value::Null).await?;
        let parent = s(&commit["parents"][0], "sha");
        let original = self
            .gh(&format!("git/commits/{parent}"), Value::Null)
            .await?;
        self.branch_pr(
            &format!("samebot/revert-{pr}"),
            &format!("Revert #{pr}"),
            s(&original["tree"], "sha"),
            sha,
            "Restore the tree before the latest merge.",
        )
        .await
    }
    pub async fn controls(
        &self,
        ch: &str,
        pr: i32,
        url: &str,
        merged: bool,
        revision: Option<&str>,
    ) -> Result<()> {
        let suffix = revision.map(|sha| format!(":{sha}")).unwrap_or_default();
        let button = |action: &str, label: &str, style: i32| json!({"type":2,"custom_id":format!("selffix:{action}:{pr}{suffix}"),"label":label,"style":style});
        let buttons = if merged {
            vec![button("revert", "Revert", 4)]
        } else {
            vec![
                button("merge", "Merge", 3),
                button("changes", "Request changes", 2),
            ]
        };
        self.discord.api(Method::POST,&format!("/channels/{ch}/messages"),json!({"content":url,"components":[{"type":1,"components":buttons}],"allowed_mentions":{"parse":[]}})).await?;
        Ok(())
    }
    pub async fn ship(&self, ch: &str, button: &str, actor: &str) -> Result<String> {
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
        let sha: &str = job.get("sha");
        if action == "revert" && job.get::<&str, _>("status") == "merged" {
            let pull = self.revert(pr, sha).await?;
            self.track_pull(&format!("revert-{pr}"), ch, &pull).await?;
            return Ok("opened a revert for review".into());
        }
        ensure!(
            job.get::<&str, _>("status") == "review",
            "not awaiting review"
        );
        let expected = job
            .get::<Option<&str>, _>("branch")
            .filter(|branch| branch.starts_with("samebot/"))
            .map(|_| sha);
        if parts.next() != expected {
            return Ok("this review is stale. use the latest controls.".into());
        }
        self.checked_pull(pr, job.get("id"), sha).await?;
        if action == "changes" {
            if job.get::<Option<String>, _>("branch").is_none() {
                return Ok("review revert changes on GitHub".into());
            }
            sqlx::query("update samebot.jobs set status='feedback',updated=now() where pr=$1")
                .bind(pr)
                .execute(&self.db)
                .await?;
            return Ok("reply here with the changes you want".into());
        }
        ensure!(action == "merge", "unexpected button");
        let checks = self
            .gh(&format!("commits/{sha}/check-runs"), Value::Null)
            .await?;
        let ci = checks["check_runs"].as_array().context("checks")?;
        let status = self
            .gh(&format!("commits/{sha}/status"), Value::Null)
            .await?;
        if !ci.iter().any(|r| r["name"] == "ci")
            || ci
                .iter()
                .any(|r| r["status"] != "completed" || r["conclusion"] != "success")
            || checks["total_count"] != ci.len()
            || status["statuses"]
                .as_array()
                .is_none_or(|a| !a.is_empty() && status["state"] != "success")
        {
            return Ok("waiting for passing CI on this revision".into());
        }
        let merged: Value = self
            .gh_request(Method::PUT, &format!("pulls/{pr}/merge"))?
            .json(&json!({"sha":sha,"merge_method":"squash"}))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        ensure!(merged["merged"] == true, "merge declined");
        sqlx::query("update samebot.jobs set status='merged',sha=$2,updated=now() where pr=$1")
            .bind(pr)
            .bind(s(&merged, "sha"))
            .execute(&self.db)
            .await?;
        self.controls(ch, pr, &format!("merged #{pr}"), true, None)
            .await?;
        Ok("deploy started".into())
    }
    pub async fn track_pull(&self, id: &str, ch: &str, pull: &Value) -> Result<()> {
        let pr = i32::try_from(pull["number"].as_i64().context("PR number")?)?;
        let branch: Option<String> = sqlx::query_scalar("insert into samebot.jobs(id,channel,thread,task,status,pr,sha) values($1,$2,$2,$3,'review',$4,$5)
 on conflict(id) do update set status='review',pr=$4,sha=$5,updated=now() returning branch").bind(id).bind(ch).bind(s(pull,"title")).bind(pr).bind(s(&pull["head"],"sha")).fetch_one(&self.db).await?;
        let revision = branch
            .filter(|b| b.starts_with("samebot/"))
            .map(|_| s(&pull["head"], "sha"));
        self.controls(ch, pr, s(pull, "html_url"), false, revision)
            .await
    }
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
