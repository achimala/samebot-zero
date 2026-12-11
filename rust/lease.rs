// Session advisory locks are unsafe on a transaction pooler. Use the same
// database lease across Render's overlapping worker deployments.
use super::*;
pub async fn acquire(db: &PgPool) -> Result<String> {
    let owner: String = sqlx::query_scalar("select gen_random_uuid()::text")
        .fetch_one(db)
        .await?;
    loop {
        let row=sqlx::query("insert into public.samebot_runtime_locks (lock_name,owner_id,expires_at)
          values('samebot-zero.discord',$1,now()+interval '90 seconds')
          on conflict(lock_name) do update set owner_id=excluded.owner_id,expires_at=excluded.expires_at,updated_at=now()
          where samebot_runtime_locks.expires_at<now()").bind(&owner).execute(db).await?;
        if row.rows_affected() == 1 {
            return Ok(owner);
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}
pub async fn renew(db: &PgPool, owner: &str) -> Result<()> {
    loop {
        tokio::time::sleep(Duration::from_secs(15)).await;
        let query=sqlx::query("update public.samebot_runtime_locks set expires_at=now()+interval '90 seconds',updated_at=now() where owner_id=$1 and expires_at>now()").bind(owner).execute(db);
        let result = tokio::time::timeout(Duration::from_secs(25), query).await??;
        ensure!(result.rows_affected() == 1, "lost Discord lease");
    }
}
