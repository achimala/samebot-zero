// Session advisory locks are unsafe on a transaction pooler. Use the same
// database lease across Render's overlapping worker deployments.
use super::*;
use tokio::time::{Instant, sleep, timeout_at};

pub struct Lease {
    owner: String,
    pub crashed: bool,
    renewed: Instant,
    // A restarted process can reclaim its own Render instance's lease immediately.
    // The OS releases this local lock even on SIGKILL.
    _local: Option<std::fs::File>,
}
pub async fn acquire(db: &PgPool) -> Result<Lease> {
    let instance = env_or("RENDER_INSTANCE_ID", "");
    let local = if instance.is_empty() {
        None
    } else {
        let path = env::temp_dir().join(format!("samebot-{}.lock", owner_digest(&instance)));
        let file = std::fs::File::options()
            .create(true)
            .append(true)
            .open(path)?;
        file.try_lock().context("another worker on this instance")?;
        Some(file)
    };
    let uuid: String = sqlx::query_scalar("select gen_random_uuid()::text")
        .fetch_one(db)
        .await?;
    let owner = format!("{instance}:{uuid}");
    let mut waiting = false;
    loop {
        let renewed = Instant::now();
        // Clean shutdown deletes the row. Only an UPDATE takes over a stale lease.
        let claim = sqlx::query_scalar::<_, bool>(
            "insert into public.samebot_runtime_locks (lock_name,owner_id,expires_at)
             values('samebot-zero.discord',$1,now()+interval '90 seconds')
             on conflict(lock_name) do update set owner_id=excluded.owner_id,expires_at=excluded.expires_at,updated_at=now()
             where samebot_runtime_locks.expires_at<now()
                or ($2<>'' and split_part(samebot_runtime_locks.owner_id,':',1)=$2)
             returning xmax<>0")
            .bind(&owner).bind(&instance).fetch_optional(db);
        match tokio::time::timeout(Duration::from_secs(25), claim).await {
            Ok(Ok(Some(crashed))) => {
                return Ok(Lease {
                    owner,
                    crashed,
                    renewed,
                    _local: local,
                });
            }
            Ok(Ok(None)) => {
                if !waiting {
                    log(30, "waiting for Discord lease", json!({}));
                    waiting = true;
                }
            }
            Ok(Err(e)) => log(
                40,
                "lease claim failed, retrying",
                json!({"error":e.to_string()}),
            ),
            Err(_) => log(40, "lease claim timed out, retrying", json!({})),
        }
        sleep(Duration::from_secs(2)).await;
    }
}
impl Lease {
    pub async fn renew(&self, db: &PgPool) -> Result<()> {
        let mut renewed = self.renewed;
        loop {
            // Retry transient outages but stop before Discord could have two owners.
            let deadline = renewed + Duration::from_secs(75);
            timeout_at(deadline, sleep(Duration::from_secs(15))).await?;
            let start = Instant::now();
            let query = sqlx::query(
                "update public.samebot_runtime_locks set expires_at=now()+interval '90 seconds',updated_at=now()
                 where lock_name='samebot-zero.discord' and owner_id=$1 and expires_at>now()",
            ).bind(&self.owner).execute(db);
            match timeout_at(deadline.min(start + Duration::from_secs(25)), query).await {
                Ok(Ok(result)) => {
                    ensure!(result.rows_affected() == 1, "lost Discord lease");
                    renewed = start;
                }
                _ => log(40, "lease renewal failed, retrying", json!({})),
            }
        }
    }
    pub async fn release(&self, db: &PgPool) -> Result<()> {
        sqlx::query("delete from public.samebot_runtime_locks where lock_name='samebot-zero.discord' and owner_id=$1")
            .bind(&self.owner).execute(db).await?;
        Ok(())
    }
}

impl Bot {
    pub async fn startup(&self, crashed: bool) -> Result<()> {
        let ch = &self.home;
        let ids = self.backfill(ch, "").await?;
        if !crashed || ids.is_empty() || automation::quiet(self.clock()) {
            return Ok(());
        }
        let rows: Vec<(String, String, String, i64)> = sqlx::query_as(
            "select id,author,body,round(extract(epoch from now()-created))::bigint
             from samebot.chat where channel=$1 and id=any($2)
             and not (author='samebot' and body='(silent)') order by created desc,seq desc limit 10",
        )
        .bind(ch)
        .bind(&ids)
        .fetch_all(&self.db)
        .await?;
        if rows.first().is_none_or(|r| r.3 > 86400) {
            return Ok(());
        }
        let context = decisions::format_context(rows);
        let date = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let id = format!("startup-{date}");
        let response = self.response(ch,&id,json!({
            "instructions":format!("you are samebot, a hyper-intelligent, lowercase-talking friend with a dry, sarcastic British tone.\nCurrent date: {date}\nRespond in lowercase only."),
            "input":[
                {"role":"user","content":format!("Recent conversation context:\n{context}")},
                {"role":"user","content":"You just came back online after crashing unexpectedly. Write a brief announcement letting the channel know you're back. This is not a reply: do not answer or respond to any of the messages above, they will be handled separately. Keep it short; the conversation is only there to set the tone."}
            ],
            "max_output_tokens":1200
        }),None).await?;
        if automation::quiet(self.clock()) {
            return Ok(());
        }
        self.say(&id, ch, &model::text(&response)).await
    }
}
