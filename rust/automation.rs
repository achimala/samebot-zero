use super::*;
use chrono::{DateTime, Datelike, Days, Months, NaiveDateTime, TimeZone, Timelike, Utc};
use chrono_tz::{America::Los_Angeles, Tz};
use sqlx::Row;

pub fn tool() -> Value {
    json!({"type":"function","name":"schedule","strict":true,
    "description":"Wake yourself in this conversation with the given task, context and normal tools. List for IDs, usage for monthly spending. Replace supplies a full new schedule. Unused fields null.",
    "parameters":{"type":"object","additionalProperties":false,
    "required":["action","proactive","id","task","at","timezone","repeat","count"],
    "properties":{
        "action":{"type":"string","enum":["create","list","replace","cancel","usage"]},
        "id":{"type":["integer","null"]},
        "proactive":{"type":["boolean","null"],"description":"True for your own initiative, false for a user request. Self-initiated wakes wait through quiet hours."},
        "task":{"type":["string","null"],"description":"What to do or reconsider when you wake. Preserve the user's goal and any conditions for staying silent."},
        "at":{"type":["string","null"],"description":"First local occurrence YYYY-MM-DDTHH:MM"},
        "timezone":{"type":["string","null"],"description":"IANA time zone, default America/Los_Angeles"},
        "repeat":{"type":["string","null"],"enum":["once","daily","weekdays","weekly","monthly",null]},
        "count":{"type":["integer","null"],"description":"Total occurrences including first. Null for ongoing."}
    }}})
}
pub fn idea_time(at: &str, now: DateTime<Utc>) -> Option<i64> {
    let local = NaiveDateTime::parse_from_str(at, "%Y-%m-%dT%H:%M").ok()?;
    let when = Los_Angeles.from_local_datetime(&local).earliest()?;
    (when > now).then_some(when.timestamp())
}
pub fn quiet(now: DateTime<Utc>) -> bool {
    !(8..22).contains(&now.with_timezone(&Los_Angeles).hour())
}
fn next(local: NaiveDateTime, cadence: &str, day: u32) -> Option<NaiveDateTime> {
    match cadence {
        "monthly" => {
            let start = local.with_day(1)?.checked_add_months(Months::new(1))?;
            let end = start
                .checked_add_months(Months::new(1))?
                .checked_sub_days(Days::new(1))?;
            start.with_day(day.min(end.day()))
        }
        "weekly" => local.checked_add_days(Days::new(7)),
        "weekdays" => {
            let mut date = local.checked_add_days(Days::new(1))?;
            while date.weekday().number_from_monday() > 5 {
                date = date.checked_add_days(Days::new(1))?;
            }
            Some(date)
        }
        "daily" => local.checked_add_days(Days::new(1)),
        _ => None,
    }
}
impl Bot {
    pub fn clock(&self) -> DateTime<Utc> {
        if self.test
            && let Ok(t) = env::var("FAKECORD_NOW")
        {
            return t.parse().expect("invalid Fakecord time");
        }
        Utc::now()
    }
    pub async fn manage_schedule(&self, ch: &str, actor: &str, a: &Value) -> Result<Value> {
        let action = s(a, "action");
        if action == "usage" {
            let (_, automatic) = self.spending().await?;
            return Ok(
                json!({"automation_month_usd":automatic,"automation_limit_usd":monthly_pool()?}),
            );
        }
        if action == "list" {
            let rows:Vec<Value>=sqlx::query_scalar("select jsonb_build_object('id',id,'proactive',creator=$3,'task',task,'repeat',cadence,'remaining',remaining,'timezone',zone,'next',to_timestamp(due) at time zone zone,'mine',creator=$2)
                from samebot.schedules where channel=$1 and due is not null order by due,id")
                .bind(ch).bind(actor).bind(&self.discord.id).fetch_all(&self.db).await?;
            return Ok(json!(rows));
        }
        let mut tx = self.db.begin().await?;
        if matches!(action, "cancel" | "replace") {
            let changed=sqlx::query("update samebot.schedules set due=null,cancelled=true where id=$1 and channel=$2 and (creator=$3 or $4 or (creator=$5 and $6)) and not cancelled")
                .bind(a["id"].as_i64()).bind(ch).bind(actor).bind(self.is_owner(actor)).bind(&self.discord.id).bind(action=="cancel").execute(&mut *tx).await?;
            if changed.rows_affected() == 0 {
                return Ok(json!(
                    "No matching schedule you can change in this conversation."
                ));
            }
            if action == "cancel" {
                tx.commit().await?;
                return Ok(json!(
                    "Cancelled future runs. Work already started can still incur costs."
                ));
            }
        } else if action != "create" {
            return Ok(json!("Unknown scheduling action."));
        }
        let task = s(a, "task").trim();
        if task.is_empty() || task.contains("sk-ant-") {
            return Ok(json!("Specify a task without credentials."));
        }
        let creator = if a["proactive"] == true {
            &self.discord.id
        } else {
            actor
        };
        let Ok(zone) = a["timezone"]
            .as_str()
            .unwrap_or("America/Los_Angeles")
            .parse::<Tz>()
        else {
            return Ok(json!("Specify an IANA timezone."));
        };
        let Ok(local) = NaiveDateTime::parse_from_str(s(a, "at"), "%Y-%m-%dT%H:%M") else {
            return Ok(json!("Provide the first local date and time."));
        };
        let Some(first) = zone.from_local_datetime(&local).earliest() else {
            return Ok(json!("That local time doesn't exist. Choose another."));
        };
        if first <= self.clock() {
            return Ok(json!("First occurrence must be in the future."));
        }
        let cadence = a["repeat"].as_str().unwrap_or("once");
        let count = if cadence == "once" {
            if a["count"].as_i64().is_some_and(|n| n != 1) {
                return Ok(json!(
                    "Choose a repeating cadence for more than one occurrence."
                ));
            }
            Some(1)
        } else {
            a["count"].as_i64()
        };
        if !matches!(
            cadence,
            "once" | "daily" | "weekly" | "weekdays" | "monthly"
        ) || count.is_some_and(|n| n <= 0 || n > i32::MAX as i64)
            || (cadence == "weekdays" && local.weekday().number_from_monday() > 5)
        {
            return Ok(json!(
                "Check the recurrence, first weekday and positive count."
            ));
        }
        let id:i64=sqlx::query_scalar("insert into samebot.schedules(channel,creator,task,zone,cadence,due,remaining,anchor_day) values($1,$2,$3,$4,$5,$6,$7,$8) returning id")
            .bind(ch).bind(creator).bind(task).bind(zone.name()).bind(cadence).bind(first.timestamp()).bind(count.map(|n|n as i32)).bind(local.day() as i32).fetch_one(&mut *tx).await?;
        tx.commit().await?;
        Ok(
            json!({"saved":id,"proactive":creator==self.discord.id,"first":first.to_rfc3339(),"zone":zone.name(),"repeat":cadence,"count":count}),
        )
    }

    pub async fn due_schedules(&self) -> Result<()> {
        let now = self.clock();
        let mut tx = self.db.begin().await?;
        let rows = sqlx::query(
            "select * from samebot.schedules where due <= $1 order by due for update skip locked",
        )
        .bind(now.timestamp())
        .fetch_all(&mut *tx)
        .await?;
        for row in rows {
            let proactive = row.get::<&str, _>("creator") == self.discord.id;
            if proactive && quiet(now) {
                continue;
            }
            let id: i64 = row.get("id");
            let zone: Tz = row.get::<&str, _>("zone").parse()?;
            let mut left: Option<i32> = row.get("remaining");
            let mut due: i64 = row.get("due");
            let mut wall = DateTime::from_timestamp(due, 0)
                .context("bad due date")?
                .with_timezone(&zone)
                .naive_local();
            // Coalesce downtime to the latest elapsed slot. Never replay a burst of old reports.
            let following = loop {
                if left == Some(1) {
                    break None;
                }
                let Some(n) = next(
                    wall,
                    row.get("cadence"),
                    row.get::<i32, _>("anchor_day") as u32,
                ) else {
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
            sqlx::query("insert into samebot.events(id,channel,kind,data) values($1,$2,'WAKE',$3)")
                .bind(format!("wake-{id}-{due}"))
                .bind(row.get::<&str, _>("channel"))
                .bind(json!({"schedule":id,"due":due,"proactive":proactive}))
                .execute(&mut *tx)
                .await?;
            sqlx::query("update samebot.schedules set due=$2,remaining=$3 where id=$1")
                .bind(id)
                .bind(following)
                .bind(if following.is_some() { left } else { None })
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        self.queued.notify_one();
        Ok(())
    }

    pub async fn wake(&self, id: &str, ch: &str, data: &Value) -> Result<()> {
        let schedule = sqlx::query_as::<_, (String, String, String)>(
            "select creator,task,zone from samebot.schedules where id=$1 and channel=$2 and not cancelled")
            .bind(data["schedule"].as_i64()).bind(ch).fetch_optional(&self.db).await?;
        let Some((actor, task, zone)) = schedule else {
            return Ok(());
        };
        let zone: Tz = zone.parse()?;
        let now = self.clock();
        let due = DateTime::from_timestamp(data["due"].as_i64().context("missing due")?, 0)
            .context("bad due")?;
        let source = if actor == self.discord.id {
            "your own idea"
        } else {
            "user request"
        };
        let channel = self.channel_info(ch).await;
        let trigger = format!(
            "Scheduled wake #{} in {} ({source}). Due {}. Now {}. Task: {task}",
            data["schedule"],
            channel.label,
            due.with_timezone(&zone),
            now.with_timezone(&zone)
        );
        let event = json!({"author":{"id":actor},"channel_id":ch,"guild_id":channel.guild_id});
        self.wake_turn(id, ch, &trigger, &event).await
    }
}

// Discord message IDs are numeric. Wake events retain their own namespace through tool jobs.
pub fn scheduled(id: &str) -> bool {
    id.starts_with("wake-")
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
    let feb = next(jan, "monthly", 31).unwrap();
    assert_eq!(feb.day(), 29);
    assert_eq!(next(feb, "monthly", 31).unwrap().day(), 31);
    let fri = "2026-03-06T09:00:00".parse().unwrap();
    let mon = next(fri, "weekdays", 6).unwrap();
    assert_eq!(mon.day(), 9);
    assert_eq!(
        (Los_Angeles.from_local_datetime(&mon).unwrap()
            - Los_Angeles.from_local_datetime(&fri).unwrap())
        .num_hours(),
        71
    );
}
