use super::*;
use chrono::{Timelike, Utc};
use chrono_tz::America::Los_Angeles;

#[derive(Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "task", rename_all = "lowercase")]
pub enum Task {
    Daily,
    Summary,
    Detect { last: String },
    Idle { last: String },
}

fn daily(hour: u32) -> Option<Task> {
    match hour {
        4 => Some(Task::Summary),
        8 => Some(Task::Daily),
        _ => None,
    }
}
impl Bot {
    pub async fn schedule_task(&self, id: String, ch: &str, task: Task) -> Result<()> {
        let mut data = serde_json::to_value(task)?;
        data["id"] = id.into();
        data["channel_id"] = ch.into();
        self.ingest(EventKind::Schedule, data).await
    }
    async fn schedule_tick(&self) -> Result<()> {
        let now = Utc::now().with_timezone(&Los_Angeles);
        if let Some(task) = daily(now.hour()) {
            let ch = if task == Task::Daily {
                env_or("IMAGE_OF_DAY_CHANNEL_ID", &self.home)
            } else {
                "maintenance".into()
            };
            let key = if task == Task::Daily {
                "daily"
            } else {
                "summary"
            };
            self.schedule_task(format!("{key}-{}", now.date_naive()), &ch, task)
                .await?;
        }
        let idle = self.scrapbook_state.lock().unwrap().idle();
        if let Some(id) = idle
            && !automation::quiet(Utc::now())
        {
            self.schedule_task(format!("idle-{id}"), &self.home, Task::Idle { last: id })
                .await?;
        }
        Ok(())
    }
    pub async fn schedule(self) {
        loop {
            if let Err(e) = self.due_schedules().await {
                log(40, "schedule failed", json!({"error":e.to_string()}));
            }
            if !self.test
                && let Err(e) = self.schedule_tick().await
            {
                log(40, "schedule failed", json!({"error":e.to_string()}))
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
        let today = Utc::now()
            .with_timezone(&Los_Angeles)
            .format("%A, %b %d")
            .to_string();
        let (system, user) = daily_prompt(
            &today,
            &subjects,
            if count > 2 { Some(&history) } else { None },
        );
        let result = self.structured(ch,id,&system,&user,&[],json!({
            "type":"object","additionalProperties":false,"required":["prompt","caption"],
            "properties":{
                "prompt":{"type":"string","description":"The image generation prompt"},
                "caption":{"type":"string","description":"A short caption to post with the image"}
            }
        })).await?;
        let prompt = s(&result, "prompt");
        ensure!(!prompt.is_empty(), "missing daily prompt");
        let caption = result["caption"]
            .as_str()
            .context("missing daily caption")?;
        let (ext, picture) = self.still(prompt, "1:1", true).await?;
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
fn daily_tasks_have_distinct_windows() {
    assert_eq!(daily(4), Some(Task::Summary));
    assert_eq!(daily(8), Some(Task::Daily));
    assert_eq!(daily(9), None);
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
