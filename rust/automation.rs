use super::*;
use chrono::{DateTime, Datelike, Days, Months, NaiveDateTime, TimeZone, Timelike, Utc};
use chrono_tz::{America::Los_Angeles, Tz};
use contract::{Cadence, ChannelId, Schedule, UserId};
#[derive(serde::Serialize, serde::Deserialize)]
pub struct Wake {
    schedule: i64,
    due: i64,
    proactive: bool,
}

pub fn idea_time(at: &str, now: DateTime<Utc>) -> Option<i64> {
    let local = NaiveDateTime::parse_from_str(at, "%Y-%m-%dT%H:%M").ok()?;
    let when = Los_Angeles.from_local_datetime(&local).earliest()?;
    (when > now).then_some(when.timestamp())
}
pub fn quiet(now: DateTime<Utc>) -> bool {
    !(8..22).contains(&now.with_timezone(&Los_Angeles).hour())
}
fn next(local: NaiveDateTime, cadence: Cadence, day: u32) -> Option<NaiveDateTime> {
    match cadence {
        Cadence::Monthly => {
            let start = local.with_day(1)?.checked_add_months(Months::new(1))?;
            let end = start
                .checked_add_months(Months::new(1))?
                .checked_sub_days(Days::new(1))?;
            start.with_day(day.min(end.day()))
        }
        Cadence::Weekly => local.checked_add_days(Days::new(7)),
        Cadence::Weekdays => {
            let mut date = local.checked_add_days(Days::new(1))?;
            while date.weekday().number_from_monday() > 5 {
                date = date.checked_add_days(Days::new(1))?;
            }
            Some(date)
        }
        Cadence::Daily => local.checked_add_days(Days::new(1)),
        Cadence::Once => None,
    }
}
impl Bot {
    pub fn clock(&self) -> DateTime<Utc> {
        self.fake_now.unwrap_or_else(Utc::now)
    }
    pub async fn manage_schedule(
        &self,
        ChannelId(ch): ChannelId<'_>,
        UserId(actor): UserId<'_>,
        request: &Schedule,
    ) -> Result<Value> {
        let (plan, mut tx) = match request {
            Schedule::Usage => {
                let (_, automatic) = self.spending().await?;
                return Ok(
                    json!({"automation_month_usd":automatic,"automation_limit_usd":monthly_pool()?}),
                );
            }
            Schedule::List => {
                let rows:Vec<Value>=sqlx::query_scalar!(r#"select jsonb_build_object('id',id,'proactive',creator=$3,'task',task,'repeat',cadence,'remaining',remaining,'timezone',zone,'next',to_timestamp(due) at time zone zone,'mine',creator=$2)
                as "value!" from samebot.schedules where channel=$1 and builtin is null and due is not null order by due,id"#,ch,actor,&self.discord.id).fetch_all(&self.db).await?;
                return Ok(json!(rows));
            }
            Schedule::Create { plan } => (plan, self.db.begin().await?),
            Schedule::Cancel { id } | Schedule::Replace { id, .. } => {
                let mut tx = self.db.begin().await?;
                let changed=sqlx::query!("update samebot.schedules set due=null,cancelled=true where id=$1 and channel=$2 and builtin is null and (creator=$3 or $4 or (creator=$5 and $6)) and not cancelled",id,ch,actor,self.is_owner(actor),&self.discord.id,matches!(request,Schedule::Cancel{..})).execute(&mut *tx).await?;
                if changed.rows_affected() == 0 {
                    return Ok(json!(
                        "No matching schedule you can change in this conversation."
                    ));
                }
                let Schedule::Replace { plan, .. } = request else {
                    tx.commit().await?;
                    return Ok(json!(
                        "Cancelled future runs. Work already started can still incur costs."
                    ));
                };
                (plan, tx)
            }
        };
        let task = plan.task.trim();
        if task.is_empty() || task.contains("sk-ant-") {
            return Ok(json!("Specify a task without credentials."));
        }
        let creator = if plan.proactive {
            &self.discord.id
        } else {
            actor
        };
        let Ok(zone) = plan
            .timezone
            .as_deref()
            .unwrap_or("America/Los_Angeles")
            .parse::<Tz>()
        else {
            return Ok(json!("Specify an IANA timezone."));
        };
        let Ok(local) = NaiveDateTime::parse_from_str(&plan.at, "%Y-%m-%dT%H:%M") else {
            return Ok(json!("Provide the first local date and time."));
        };
        let Some(first) = zone.from_local_datetime(&local).earliest() else {
            return Ok(json!("That local time doesn't exist. Choose another."));
        };
        if first <= self.clock() {
            return Ok(json!("First occurrence must be in the future."));
        }
        let cadence = plan.repeat.unwrap_or_default();
        let count = if cadence == Cadence::Once {
            if plan.count.is_some_and(|n| n != 1) {
                return Ok(json!(
                    "Choose a repeating cadence for more than one occurrence."
                ));
            }
            Some(1)
        } else {
            plan.count
        };
        if count.is_some_and(|n| n <= 0)
            || (cadence == Cadence::Weekdays && local.weekday().number_from_monday() > 5)
        {
            return Ok(json!(
                "Check the recurrence, first weekday and positive count."
            ));
        }
        let id:i64=sqlx::query_scalar!("insert into samebot.schedules(channel,creator,task,zone,cadence,due,remaining,anchor_day) values($1,$2,$3,$4,$5,$6,$7,$8) returning id",ch,creator,task,zone.name(),cadence as Cadence,first.timestamp(),count,local.day() as i32).fetch_one(&mut *tx).await?;
        tx.commit().await?;
        Ok(
            json!({"saved":id,"proactive":creator==self.discord.id,"first":first.to_rfc3339(),"zone":zone.name(),"repeat":cadence,"count":count}),
        )
    }

    pub async fn due_schedules(&self) -> Result<()> {
        let now = self.clock();
        let ids = sqlx::query_scalar!("select id from samebot.schedules where due <= $1 and not ($2 and creator=$3 and builtin is distinct from $4::jsonb) order by due,id",
            now.timestamp(), quiet(now), &self.discord.id,json!(schedule::Task::Summary)).fetch_all(&self.db).await?;
        for id in ids {
            if let Err(e) = self.advance_schedule(id, now).await {
                log(
                    Log::ScheduleFailed,
                    json!({"schedule":id,"error":e.to_string()}),
                );
            }
        }
        Ok(())
    }

    async fn advance_schedule(&self, id: i64, now: DateTime<Utc>) -> Result<()> {
        let mut tx = self.db.begin().await?;
        let Some(row)=sqlx::query!(r#"select creator,channel,zone,remaining,due as "due!",cadence as "cadence!: Cadence",anchor_day,builtin as "builtin: sqlx::types::Json<schedule::Task>"
            from samebot.schedules where id=$1 and due <= $2 for update skip locked"#,id,now.timestamp()).fetch_optional(&mut *tx).await? else {return Ok(())};
        let proactive = row.creator == self.discord.id;
        let zone: Tz = row.zone.parse()?;
        let mut left: Option<i32> = row.remaining;
        let mut due: i64 = row.due;
        let mut wall = DateTime::from_timestamp(due, 0)
            .context("bad due date")?
            .with_timezone(&zone)
            .naive_local();
        // Coalesce downtime to the latest elapsed slot. Never replay a burst of old reports.
        let following = loop {
            if left == Some(1) {
                break None;
            }
            let Some(n) = next(wall, row.cadence, row.anchor_day as u32) else {
                break None;
            };
            wall = n;
            let Some(t) = zone.from_local_datetime(&wall).earliest() else {
                continue;
            };
            left = left.map(|n| n - 1);
            if t > now {
                break Some(t.timestamp());
            }
            due = t.timestamp();
        };
        // Use the normal per-channel queue. Advancing and enqueueing commit together.
        let (key, kind, data) = if let Some(sqlx::types::Json(task)) = row.builtin {
            (task.event_id(now), EventKind::Schedule, json!(task))
        } else {
            (
                format!("wake-{id}-{due}"),
                EventKind::Wake,
                json!(Wake {
                    schedule: id,
                    due,
                    proactive
                }),
            )
        };
        sqlx::query!(
            "insert into samebot.events(id,channel,kind,data) values($1,$2,$3,$4) on conflict (id) do nothing",
            key, row.channel, kind as EventKind, data
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query!(
            "update samebot.schedules set due=$2,remaining=$3 where id=$1",
            id,
            following,
            if following.is_some() { left } else { None }
        )
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        self.queued.notify_one();
        Ok(())
    }

    pub async fn wake(&self, id: &str, ch: &str, data: Wake) -> Result<()> {
        let Some(row)=sqlx::query!("select creator,task,zone from samebot.schedules where id=$1 and channel=$2 and not cancelled",data.schedule,ch).fetch_optional(&self.db).await? else{return Ok(())};
        let (actor, task, zone) = (row.creator, row.task, row.zone);
        let zone: Tz = zone.parse()?;
        let now = self.clock();
        let due = DateTime::from_timestamp(data.due, 0).context("bad due")?;
        let source = if actor == self.discord.id {
            "your own idea"
        } else {
            "user request"
        };
        let channel = self.channel_info(ch).await;
        let trigger = format!(
            "Scheduled wake #{} in {} ({source}). Due {}. Now {}. Task: {task}",
            data.schedule,
            channel.label,
            due.with_timezone(&zone),
            now.with_timezone(&zone)
        );
        let caller = contract::Caller {
            channel: ChannelId(ch),
            user: UserId(&actor),
            guild: &channel.guild_id,
        };
        self.wake_turn(id, caller, &trigger).await
    }
}

pub fn monthly_pool() -> Result<f64> {
    let pool: f64 = env_or("AUTOMATION_MONTHLY_USD", "15").parse()?;
    ensure!(pool.is_finite() && pool >= 0., "invalid automation budget");
    Ok(pool)
}
#[test]
fn pacific_nights_and_calendar_boundaries() {
    for (time, expected) in [
        ("2026-12-14T05:59:00Z", false),
        ("2026-12-14T06:00:00Z", true),
        ("2026-12-14T15:59:00Z", true),
        ("2026-12-14T16:00:00Z", false),
        ("2026-07-14T05:00:00Z", true),
        ("2026-07-14T15:00:00Z", false),
    ] {
        assert_eq!(quiet(time.parse().unwrap()), expected)
    }
    let jan = "2028-01-31T09:00:00".parse().unwrap();
    let feb = next(jan, Cadence::Monthly, 31).unwrap();
    assert_eq!(feb.day(), 29);
    assert_eq!(next(feb, Cadence::Monthly, 31).unwrap().day(), 31);
    let fri = "2026-03-06T09:00:00".parse().unwrap();
    let mon = next(fri, Cadence::Weekdays, 6).unwrap();
    assert_eq!(mon.day(), 9);
    assert_eq!(
        (Los_Angeles.from_local_datetime(&mon).unwrap()
            - Los_Angeles.from_local_datetime(&fri).unwrap())
        .num_hours(),
        71
    );
}
