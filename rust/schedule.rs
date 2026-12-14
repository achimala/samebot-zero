use super::*;
use chrono::{DateTime, Days, TimeZone, Timelike, Utc};
use chrono_tz::America::Los_Angeles;

#[derive(Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "task", rename_all = "lowercase")]
pub enum Task {
    Daily,
    Summary,
    Detect { last: String },
    Idle { last: String },
}

impl Task {
    // Match existing event IDs so a deploy during a posting window cannot repeat it.
    pub fn event_id(&self, now: DateTime<Utc>) -> String {
        let date = now.with_timezone(&Los_Angeles).date_naive();
        match self {
            Self::Daily => format!("daily-{date}"),
            Self::Summary => format!("summary-{date}"),
            Self::Idle { last } => format!("idle-{last}"),
            Self::Detect { last } => format!("detect-{last}"),
        }
    }
}

fn first_daily(now: DateTime<Utc>, hour: u32) -> Result<i64> {
    let local = now.with_timezone(&Los_Angeles);
    // A restart within the original hour can catch up. Don't send breakfast at noon.
    let date = local
        .date_naive()
        .checked_add_days(Days::new(u64::from(local.hour() > hour)))
        .context("invalid schedule date")?;
    let wall = date
        .and_hms_opt(hour, 0, 0)
        .context("invalid schedule hour")?;
    Ok(Los_Angeles
        .from_local_datetime(&wall)
        .single()
        .context("invalid Pacific time")?
        .timestamp())
}

impl Bot {
    async fn daily_schedules(&self) -> Result<()> {
        let image_channel = env_or("IMAGE_OF_DAY_CHANNEL_ID", &self.home);
        let now = self.clock();
        for (task, channel, hour, name) in [
            (Task::Summary, "maintenance", 4, "Nightly maintenance"),
            (Task::Daily, image_channel.as_str(), 8, "Image of the day"),
        ] {
            let due = first_daily(now, hour)?;
            sqlx::query!("insert into samebot.schedules as s(channel,creator,task,zone,cadence,due,anchor_day,builtin)
                values($1,$2,$3,$4,'daily',$5,1,$6)
                on conflict ((builtin->>'task')) do update set channel=excluded.channel,
                creator=excluded.creator,due=greatest(s.due,excluded.due)", channel,&self.discord.id,name,Los_Angeles.name(),due,json!(task))
                .execute(&self.db).await?;
        }
        Ok(())
    }

    pub async fn schedule(self) {
        let mut initialized = false;
        loop {
            if !initialized {
                match self.daily_schedules().await {
                    Ok(()) => initialized = true,
                    Err(e) => log(Log::ScheduleFailed, json!({"error":e.to_string()})),
                }
            }
            if let Err(e) = self.due_schedules().await {
                log(Log::ScheduleFailed, json!({"error":e.to_string()}));
            }
            tokio::time::sleep(Duration::from_millis(if self.test { 250 } else { 60000 })).await;
        }
    }
    pub async fn scheduled(&self, id: &str, ch: &str, task: Task) -> Result<()> {
        match task {
            Task::Detect { last } => self.detect_quote(&last).await,
            Task::Summary => {
                sqlx::query!("delete from samebot.assets where created < now()-interval '1 day'")
                    .execute(&self.db)
                    .await?;
                sqlx::query!("delete from samebot.link_tickets where expires<=now()")
                    .execute(&self.db)
                    .await?;
                sqlx::query!("delete from samebot.actions where created<now()-interval '30 days'")
                    .execute(&self.db)
                    .await?;
                sqlx::query!("delete from samebot.events where state in ('done','failed') and updated<now()-interval '7 days'").execute(&self.db).await?;
                self.consolidate().await
            }
            Task::Idle { .. } | Task::Daily if automation::quiet(self.clock()) => Ok(()),
            Task::Idle { last } => {
                self.once(id, async {
                    self.idle_scrapbook(id, &last).await?;
                    Ok(json!(true))
                })
                .await?;
                Ok(())
            }
            Task::Daily => {
                self.once(id, async {
                    self.image_of_day(ch, id).await?;
                    Ok(json!(true))
                })
                .await?;
                Ok(())
            }
        }
    }

    async fn image_of_day(&self, ch: &str, id: &str) -> Result<()> {
        let (count, history) = self.recent_context(ch, true).await?;
        let subjects = self.list_subjects().await?;
        let today = self
            .clock()
            .with_timezone(&Los_Angeles)
            .format("%A, %b %d")
            .to_string();
        let (system, user) = daily_prompt(
            &today,
            &subjects,
            if count > 2 { Some(&history) } else { None },
        );
        #[derive(schemars::JsonSchema, serde::Deserialize)]
        struct DailyImage {
            prompt: String,
            caption: String,
        }
        let result: DailyImage = self.structured(ch, id, &system, &user, &[]).await?;
        let (prompt, caption) = (result.prompt.as_str(), result.caption.as_str());
        ensure!(!prompt.is_empty(), "missing daily prompt");
        let (ext, picture) = self.still(prompt, contract::Aspect::Square, true).await?;
        if automation::quiet(self.clock()) {
            return Ok(());
        }
        let alt = if caption.is_empty() { prompt } else { caption };
        let sent = self
            .discord
            .upload(
                ch,
                &format!("image-of-the-day.{ext}"),
                picture,
                "",
                alt,
                json!([]),
            )
            .await;
        if let Ok(post) = &sent {
            self.record_media(ch, post).await;
        }
        if !caption.is_empty() {
            self.say(id, ch, caption).await?
        }
        sent?;
        Ok(())
    }
}

fn daily_prompt(today: &str, subjects: &[String], history: Option<&str>) -> (String, String) {
    let base="Create a JSON object with 'prompt' and 'caption' for a single focused meme image.

Pick one joke or visual idea and commit to it — one scene, one style, not a collage of random elements. The prompt should describe a concrete image, not a list of everything from the conversation.";
    let entity = if subjects.is_empty() {
        String::new()
    } else {
        format!(
            "\n\nAvailable people/entities with reference images: {}. Only include someone by name when they are central to the image. Do not feature everyone just because they are available.",
            subjects.join(", ")
        )
    };
    if let Some(history) = history {
        (
            format!(
                "{base} Reference the given date and recent conversation, but distill it into one clear visual joke.{entity}\n\nRecent conversation context (use this for inspiration or references):\n{history}"
            ),
            format!("Date: {today}. Keep caption under 120 characters."),
        )
    } else {
        (
            format!(
                "{base} Since there's little recent conversation, invent something entertaining — but still one focused idea, not a pile of random elements.{entity}"
            ),
            format!(
                "Date: {today}. Create something fun and entertaining - make up your own funny meme or story! Keep caption under 120 characters."
            ),
        )
    }
}
#[test]
fn daily_start_keeps_the_current_hour_and_skips_expired_windows_across_dst() {
    let now = "2026-03-07T16:59:00Z".parse().unwrap();
    let at = |iso: &str| iso.parse::<DateTime<Utc>>().unwrap().timestamp();
    assert_eq!(first_daily(now, 8).unwrap(), at("2026-03-07T16:00:00Z"));
    assert_eq!(first_daily(now, 4).unwrap(), at("2026-03-08T11:00:00Z"));
    assert_eq!(
        first_daily(now + chrono::TimeDelta::minutes(1), 8).unwrap(),
        at("2026-03-08T15:00:00Z")
    );
}

#[test]
fn fallback_uses_the_day_and_available_subjects() {
    let (system, user) = daily_prompt("Wednesday, Feb 04", &["duck".into(), "museum".into()], None);
    assert!(system.contains("Since there's little recent conversation"));
    assert!(system.contains("reference images: duck, museum."));
    assert_eq!(
        user,
        "Date: Wednesday, Feb 04. Create something fun and entertaining - make up your own funny meme or story! Keep caption under 120 characters."
    );
}
