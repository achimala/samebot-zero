//! An authenticated click authorizes exactly one run, including each revision.
use super::*;

#[derive(Deserialize, serde::Serialize)]
pub struct Proposal {
    pub id: String,
    pub channel: String,
    task: String,
    pr: Option<i32>,
    revision: Option<String>,
}
#[derive(Deserialize, serde::Serialize)]
pub struct Linked {
    pub actor: String,
    pub request: Proposal,
}

impl Bot {
    // The owner may choose a personal account for new work. An existing
    // review stays on its original route, even after a disconnect.
    pub async fn personal_run(&self, ch: &str, actor: &str) -> Result<bool> {
        if !self.is_owner(actor) {
            return Ok(true);
        }
        let review = sqlx::query_scalar!(
            r#"select coalesce(requester=$2,false) as "value!" from samebot.jobs
             where thread=$1 and thread<>channel and pr is not null and branch is not null
             and status not in ('merged','superseded') order by created desc limit 1"#,
            ch,
            actor
        )
        .fetch_optional(&self.db)
        .await?;
        if let Some(personal) = review {
            return Ok(personal);
        }
        Ok(sqlx::query_scalar!(r#"select exists(select 1 from samebot.coding_accounts where actor=$1 and provider='claude') as "value!""#,actor).fetch_one(&self.db).await?)
    }

    pub async fn can_review(&self, ch: &str, actor: &str) -> Result<bool> {
        if self.is_owner(actor) {
            return Ok(true);
        }
        Ok(sqlx::query_scalar!(r#"select exists(select 1 from samebot.jobs where thread=$1 and requester=$2
             and pr is not null and branch is not null and status not in ('merged','superseded')) as "value!""#,ch,actor)
        .fetch_one(&self.db)
        .await?)
    }
    pub async fn propose(
        &self,
        id: &str,
        ch: &str,
        actor: &str,
        args: &contract::Fix,
    ) -> Result<Value> {
        if accounts::origin(self.test).is_err() {
            return Ok(json!(
                "Account setup is unavailable. Currently only the owner can start a fix."
            ));
        }
        let review=sqlx::query!("select pr,sha,requester from samebot.jobs where thread=$1 and thread<>channel
             and branch is not null and status not in ('merged','superseded') order by created desc limit 1",ch).fetch_optional(&self.db).await?;
        let mut task = args.task.trim().to_string();
        let (pr, revision) = if let Some(job) = review {
            if job.requester.as_deref() != Some(actor) {
                return Ok(json!("Only the requester or owner can revise this job."));
            }
            let Some(pr) = job.pr else {
                return Ok(json!("A job is already running here."));
            };
            task = format!("Revise PR #{pr} in place. {task}");
            (Some(pr), job.sha)
        } else {
            if let Some(n) = args.issue {
                let info: github::Issue = self.gh(&format!("issues/{n}"), Value::Null).await?;
                task = format!("Fix #{n}: {}. {task}", info.title);
            }
            (None, None)
        };
        if task.contains("sk-ant-") {
            return Ok(json!("Remove any credentials and try again."));
        }
        if task.is_empty() || task.encode_utf16().count() > 1500 {
            return Ok(json!("Please provide a shorter, specific request."));
        }
        let request = Proposal {
            id: id.into(),
            channel: ch.into(),
            task,
            pr,
            revision,
        };
        if !self.post_proposal(ch, actor, &request).await? {
            return self.connect_for(ch, actor, request).await;
        }
        Ok(json!(
            "Waiting for the requester to confirm the Claude run. No job started yet."
        ))
    }

    pub async fn post_proposal(&self, ch: &str, actor: &str, request: &Proposal) -> Result<bool> {
        let id = &request.id;
        let task = &request.task;
        let cap=sqlx::query_scalar!("insert into samebot.coding_runs(id,actor,provider,version,channel,task,pr,revision,cap)
             select $1,actor,provider,version,$3,$4,$5,$6,job_limit
             from samebot.coding_accounts where actor=$2 and provider='claude'
             on conflict do nothing returning cap",id,actor,ch,task,request.pr,request.revision).fetch_optional(&self.db).await?;
        let Some(cap) = cap else { return Ok(false) };
        let dollars = accounts::usd(cap);
        let text = format!(
            "Send this task and the public repo to Claude and publish the patch and evidence for review?\n\n{task}\n\nYour Claude budget for this run is ${dollars}. The last request can exceed it. Expires in 10 minutes."
        );
        self.discord.api(reqwest::Method::POST,&format!("/channels/{ch}/messages"),json!({"content":text,"allowed_mentions":{"parse":[]},"components":[{"type":1,"components":[{"type":2,"style":1,"label":"Run with my Claude credits","custom_id":format!("coding:run:{id}")}]}]})).await?;
        Ok(true)
    }
    pub async fn approve(&self, id: &str, ch: &str, actor: &str) -> Result<String> {
        let mut tx = self.db.begin().await?;
        // Serialize approvals with competing charges and account replacement.
        let row = sqlx::query!("select r.task,r.pr,r.revision,r.cap,a.monthly_limit
             from samebot.coding_accounts a join samebot.coding_runs r using(actor,provider,version)
             where r.id=$1 and r.actor=$2 and r.channel=$3 and r.provider='claude' and r.state='pending'
             and r.created>now()-interval '10 minutes' and r.cap<=a.job_limit for update of a,r",id,actor,ch).fetch_optional(&mut *tx).await?;
        let Some(row) = row else {
            return Ok("Only the original requester can approve a current, unused request. Ask again if your account changed.".into());
        };
        let spent: i64 = sqlx::query_file_scalar!("rust/spent.sql", actor)
            .fetch_one(&mut *tx)
            .await?;
        if spent + i64::from(row.cap) > i64::from(row.monthly_limit) {
            return Ok("Monthly Claude budget exhausted or reserved. No job started.".into());
        }
        let task: &str = &row.task;
        if let Some(pr) = row.pr {
            let result = sqlx::query!("update samebot.jobs set status='queued',session=null,task=$1,branch='samebot/'||id,run_id=$2,updated=now()
                 where thread=$3 and requester=$4 and pr=$5 and sha=$6 and status in ('review','feedback','blocked','failed')",task,id,ch,actor,pr,row.revision).execute(&mut *tx).await?;
            if result.rows_affected() != 1 {
                return Ok("That review changed. Request a fresh revision.".into());
            }
        } else {
            let thread = self
                .discord
                .api(
                    reqwest::Method::POST,
                    &format!("/channels/{ch}/messages/{id}/threads"),
                    json!({"name":format!("fix: {}",clip(&task.replace('\n'," "),70))}),
                )
                .await?;
            let target = wire::Id::deserialize(thread)?.id;
            sqlx::query!(
                "insert into samebot.jobs(id,channel,thread,task,status,branch,requester,run_id)
                 values($1,$2,$3,$4,'queued','main',$5,$1)",
                id,
                ch,
                target,
                task,
                actor
            )
            .execute(&mut *tx)
            .await?;
        }
        sqlx::query!(
            "update samebot.coding_runs set state='approved',approved=now() where id=$1",
            id
        )
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok("Queued with your Claude account.".into())
    }
}
