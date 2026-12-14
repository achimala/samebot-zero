//! Discord owns the visible image, prompt history, preview state and reroll settings.
use super::*;
use crate::discord::{Discord, Upload, truncate};

const NAME: &str = r#"Generate a short, descriptive emoji name based on the user's prompt.
The name must:
- Be 2-32 characters long
- Only contain lowercase letters, numbers, and underscores
- Start with a letter
- Be descriptive of the emoji content
- Not include words like "emoji" or "icon"
- Exclude filler words and be as compact as possible, just preserving the most important words, usually only 3 words or less

Examples:
- "a cat on a chair" -> "cat_on_chair"
- "mchang as a pepe" -> "mchang_pepe"
- "cool sunglasses emoji but with tyrus's face" -> "cool_tyrus"

Return only the name, no explanation."#;

const ROBOT: &str = "You are generating a prompt for an emoji image based on conversation context.
The user has reacted with a robot emoji to request a custom emoji be generated.

Analyze the TARGET MESSAGE and its surrounding context (including any images) to determine what emoji would be most appropriate and fun.
Generate a short, clear image prompt (5-15 words) describing the emoji to create.

The prompt should describe a simple, recognizable image suitable for a Discord emoji.
Focus on the main subject/object/emotion that would make a good reaction emoji.
Be creative and contextually relevant - the emoji should feel like a natural reaction to the message.
";

fn sanitize(input: &str) -> String {
    let mut name = input
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("_")
        .trim_start_matches(|c: char| !c.is_ascii_alphabetic())
        .to_ascii_lowercase();
    name.truncate(32);
    if name.len() < 2 {
        format!("emoji_{name}")
    } else {
        name
    }
}

fn preview(name: &str, prompt: &str, status: &str) -> String {
    let mut text = format!("**:{name}:** {}", truncate(prompt, 1900));
    if !status.is_empty() {
        text.push('\n');
        text.push_str(status)
    }
    truncate(&text, 2000).to_owned()
}
fn parse_preview(content: &str) -> Option<(&str, String)> {
    let (name, body) = content.strip_prefix("**:")?.split_once(":** ")?;
    if name.is_empty()
        || !name
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
    {
        return None;
    }
    let prompt = body
        .lines()
        .filter(|line| !line.starts_with(['🔄', '❌', '✅']))
        .collect::<Vec<_>>()
        .join("\n");
    Some((name, prompt.trim().to_string()))
}

fn gif_settings(input: &str) -> [u64; 3] {
    let mut values = input.split(',');
    [(2, 60, 25), (1, 20, 12), (0, 30, 0)].map(|(min, max, default)| {
        values
            .next()
            .and_then(|v| v.trim().parse().ok())
            .filter(|n| (min..=max).contains(n))
            .unwrap_or(default)
    })
}
fn gif_button(key: &str) -> [u64; 3] {
    let value = key.rsplit('-').next().unwrap_or_default();
    if value.split('.').count() != 3
        || !value
            .split('.')
            .all(|x| !x.is_empty() && x.bytes().all(|c| c.is_ascii_digit()))
    {
        return gif_settings("");
    }
    gif_settings(&value.replace('.', ","))
}
fn preview_buttons(data: &Value) -> Value {
    let kind = s(data, "name");
    let mut reroll = format!("{kind}-reroll");
    if kind == "gifemoji" {
        let [frames, fps, delay] = ["frames", "fps", "loop_delay"].map(|k| opt(data, k).as_u64());
        reroll += &format!(
            "-{}.{}.{}",
            frames.unwrap_or(25),
            fps.unwrap_or(12),
            delay.unwrap_or(0)
        );
    }
    json!([{"type":1,"components":[
        {"type":2,"style":3,"label":"Save","custom_id":format!("{kind}-save")},
        {"type":2,"style":2,"label":"Reroll","custom_id":reroll},
        {"type":2,"style":4,"label":"Cancel","custom_id":format!("{kind}-cancel")}
    ]}])
}

impl Discord {
    pub fn reroll_modal(msg: &Value, key: &str) -> Option<Value> {
        let gif = key.starts_with("gifemoji-reroll");
        if !(gif || key.starts_with("emoji-reroll")) {
            return None;
        }
        let (name, prompt) = parse_preview(s(msg, "content"))?;
        let kind = if gif { "gifemoji" } else { "emoji" };
        let mut components = vec![
            json!({"type":18,"label":"Generation Mode","component":{
                "type":3,"custom_id":"emoji-mode","placeholder":"Choose how to generate...",
                "options":[{"label":"Start Fresh","value":"fresh","description":"Generate a completely new image","default":true},
                           {"label":"Edit Previous","value":"edit","description":"Modify the current image"}]}}),
            json!({"type":18,"label":"Emoji Name","component":{"type":4,"custom_id":"emoji-name","style":1,
                "placeholder":"Enter emoji name (2-32 chars, lowercase alphanumeric and underscores)",
                "required":true,"max_length":32,"value":name}}),
            json!({"type":18,"label":"Prompt","description":"Enter image generation prompt (or edit instructions if editing)",
                "component":{"type":4,"custom_id":"emoji-prompt","style":2,"placeholder":"Describe the emoji you want to create...",
                "required":true,"max_length":500,"value":truncate(&prompt,500)}}),
        ];
        if gif {
            let [frames, fps, delay] = gif_button(key);
            components.push(json!({"type":18,"label":"GIF Settings (frames,fps,loop_delay)",
                "component":{"type":4,"custom_id":"gif-settings","style":1,"placeholder":"e.g. 25,12,0 (frames, fps, loop_delay)",
                "required":true,"max_length":20,"value":format!("{frames},{fps},{delay}")}}));
        }
        Some(
            json!({"custom_id":format!("{kind}-reroll-modal-{}",s(msg,"id")),
            "title":if gif{"Reroll GIF Emoji"}else{"Reroll Emoji"},"components":components}),
        )
    }
}

fn field<'a>(data: &'a Value, id: &str) -> &'a str {
    data["components"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|row| {
            if row["type"] == 18 {
                &row["component"]
            } else {
                &row["components"][0]
            }
        })
        .find(|c| c["custom_id"] == id)
        .and_then(|c| c["value"].as_str().or_else(|| c["values"][0].as_str()))
        .unwrap_or_default()
}

impl Bot {
    pub fn image_request(&self, kind: MediaKind, prompt: &str, source: &Value) -> Value {
        let mut data = request(kind, prompt);
        if source["author"]["id"] == self.discord.id
            && let Some(image) = discord::image_attachment(source)
        {
            data["previous_prompt"] = image["description"].clone();
        }
        data
    }

    async fn emoji_channel(&self) -> Result<String> {
        let channels = self
            .discord
            .api(
                Method::GET,
                &format!("/guilds/{}/channels", self.emoji_guild),
                Value::Null,
            )
            .await?;
        let general = channels
            .as_array()
            .into_iter()
            .flatten()
            .find(|x| x["name"] == "general" && x["type"] == 0)
            .context("missing emoji channel")?;
        Ok(s(general, "id").to_owned())
    }

    pub async fn draw(&self, ch: &str, _actor: &str, data: &Value, url: &str) -> Result<Value> {
        let target = match s(data, "placeholder") {
            "" => Upload::Post(ch),
            id => Upload::Update(ch, id),
        };
        self.render_media(ch, data, url, target).await
    }

    // The gateway ignores our own messages. Record only the public post in its
    // original channel; emoji previews belong to the separate emoji server.
    pub async fn record_media(&self, ch: &str, message: &Value) {
        if let Err(e) = self.record_message(ch, message).await {
            log(40, "image history failed", json!({"error": e.to_string()}));
        }
    }

    async fn render_media(
        &self,
        ch: &str,
        data: &Value,
        url: &str,
        target: Upload<'_>,
    ) -> Result<Value> {
        let kind: MediaKind = serde_json::from_value(data["name"].clone())?;
        let prompt = opt(data, "prompt").as_str().context("missing prompt")?;
        let posted = if kind.emoji() {
            let name = async {
                if let Some(name) = data["emoji_name"].as_str() {
                    return Ok(sanitize(name));
                }
                let schema = json!({"type":"object","additionalProperties":false,"required":["name"],"properties":{
                    "name":{"type":"string","description":"The emoji name (2-32 chars, lowercase alphanumeric and underscores only, must start with a letter)"}}});
                let generated = self
                    .structured(ch, &format!("emoji-name-{ch}"), NAME, prompt, &[], schema)
                    .await?;
                Ok::<_, anyhow::Error>(sanitize(s(&generated, "name")))
            };
            let (name, (ext, bytes)) = tokio::try_join!(name, self.generate(ch, data, url))?;
            let general;
            let dest = match target {
                Upload::Update(..) => target,
                _ => {
                    general = self.emoji_channel().await?;
                    Upload::Post(&general)
                }
            };
            self.discord
                .send_file(
                    dest,
                    &format!("{name}.{ext}"),
                    bytes,
                    &preview(&name, prompt, ""),
                    prompt,
                    preview_buttons(data),
                )
                .await
                .context("failed to post preview")?
        } else {
            let (ext, bytes) = self.generate(ch, data, url).await?;
            let scrapbook = data["scrapbook"] == true;
            let base = match kind {
                MediaKind::Gif => "samebot-gif",
                MediaKind::Video => "samebot-video",
                _ if scrapbook => "scrapbook-memory",
                _ => "samebot-image",
            };
            let components = if kind == MediaKind::Img {
                discord::edit_button(scrapbook)
            } else {
                json!([])
            };
            let message = self
                .discord
                .send_file(
                    target,
                    &format!("{base}.{ext}"),
                    bytes,
                    s(data, "caption"),
                    &prompt_chain(s(data, "previous_prompt"), prompt),
                    components,
                )
                .await?;
            self.record_media(ch, &message).await;
            message
        };
        Ok(json!({"posted":posted["id"]}))
    }

    pub async fn media(&self, ch: &str, actor: &str, v: &Value) -> Result<String> {
        let data = &v["data"];
        let key = s(data, "custom_id");
        if let Some(id) = key
            .strip_prefix("image:submit:")
            .or_else(|| key.strip_prefix("scrapbook:submit:"))
            .or_else(|| key.strip_prefix("img-edit-modal-"))
            .or_else(|| key.strip_prefix("scrapbook-edit-modal-"))
        {
            let Some(original) = self.source_message(ch, id).await? else {
                return Ok("Couldn't find the original image to edit.".into());
            };
            let Some(file) = discord::image_attachment(&original)
                .filter(|_| original["author"]["id"] == self.discord.id)
            else {
                return Ok("Couldn't find the original image to edit.".into());
            };
            let prompt = field(
                data,
                if key.contains("-edit-modal-") {
                    "edit-prompt"
                } else {
                    "prompt"
                },
            );
            let url = s(file, "url");
            ensure!(
                !url.is_empty() && !prompt.is_empty(),
                "missing image or prompt"
            );
            let mut edit = self.image_request(MediaKind::Img, prompt, &original);
            if key.starts_with("scrapbook") {
                edit["aspect_ratio"] = json!("16:9");
                edit["scrapbook"] = json!(true);
            }
            // Private Edit requests are visible on the resulting image. Chat requests already are public.
            edit["caption"] = json!(prompt);
            if self.draw(ch, actor, &edit, url).await.is_err() {
                return Ok("Failed to edit image. Please try again.".into());
            }
        } else if discord::emoji_action(key) {
            self.preview_action(ch, v).await?;
        } else {
            let kind = s(data, "name");
            let upload = kind == "rememberimage";
            let file = opt(data, if upload { "image" } else { "reference" })
                .as_str()
                .unwrap_or_default();
            let source = &data["resolved"]["attachments"][file];
            let url = if s(source, "content_type").starts_with("image/") {
                s(source, "url")
            } else {
                ""
            };
            if upload {
                if ch != self.home || v["guild_id"] != self.guild {
                    return Ok("Use the main channel to add a shared reference image.".into());
                }
                if url.is_empty() {
                    return Ok("Please provide a valid image file".into());
                }
                return self
                    .remember_image(
                        opt(data, "name").as_str().unwrap_or_default(),
                        url,
                        s(v, "id"),
                    )
                    .await;
            }
            if matches!(kind, "emoji" | "gifemoji") {
                if s(v, "guild_id").is_empty() {
                    return Ok("This command can only be used in a server".into());
                }
                let label = if kind == "gifemoji" {
                    "GIF emoji"
                } else {
                    "Emoji"
                };
                if let Err(error) = self.draw(ch, actor, data, url).await {
                    let action = match error.to_string().as_str() {
                        "failed to post preview" | "missing emoji channel" => "post",
                        _ => "generate",
                    };
                    let name = if kind == "gifemoji" {
                        "GIF emoji"
                    } else {
                        "emoji"
                    };
                    return Ok(format!("Failed to {action} {name} preview"));
                }
                return Ok(format!(
                    "{label} preview posted! Check #general in the emoji server to save or reroll."
                ));
            }
            let failure = match kind {
                "img" => "couldn't draw that, sorry",
                "gif" => "Failed to generate GIF",
                "video" => "Failed to generate video",
                _ => anyhow::bail!("unknown command"),
            };
            return Ok(
                if self
                    .render_media(ch, data, url, Upload::Reply(v))
                    .await
                    .is_ok()
                {
                    String::new()
                } else {
                    failure.into()
                },
            );
        }
        self.discord
            .api(Method::DELETE, &self.discord.original(v), Value::Null)
            .await?;
        Ok(String::new())
    }

    async fn preview_action(&self, ch: &str, v: &Value) -> Result<()> {
        let data = &v["data"];
        let key = s(data, "custom_id");
        let modal = key.contains("-reroll-modal-");
        let id = if modal {
            key.rsplit('-').next().unwrap_or_default()
        } else {
            s(&v["message"], "id")
        };
        let _: u64 = id.parse()?;
        let path = format!("/channels/{ch}/messages/{id}");
        // Always re-read the preview. A second queued click can arrive after Save or Cancel.
        let msg = self.discord.api(Method::GET, &path, Value::Null).await?;
        let buttons = msg["components"][0]["components"]
            .as_array()
            .context("preview no longer active")?;
        ensure!(
            msg["author"]["id"] == self.discord.id
                && buttons.iter().any(|button| {
                    let existing = s(button, "custom_id");
                    if modal {
                        existing.starts_with(&format!(
                            "{}-reroll",
                            key.split('-').next().unwrap_or_default()
                        ))
                    } else {
                        existing == key
                    }
                }),
            "invalid preview"
        );
        let source = &msg["attachments"][0];
        let animated = s(source, "filename").ends_with(".gif");
        let url = s(source, "url");
        // The first Rust deployment put names only in Postgres. Existing buttons can
        // consume those previews until expiry. New previews are entirely in Discord.
        let legacy;
        let (name, prompt) = if key.starts_with("emoji:") {
            legacy = sqlx::query_scalar!("select data from samebot.assets where id=$1", id)
                .fetch_one(&self.db)
                .await?;
            ensure!(
                legacy["actor"] == v["member"]["user"]["id"],
                "wrong requester"
            );
            (s(&legacy, "name"), s(source, "description").to_owned())
        } else {
            parse_preview(s(&msg, "content")).context("invalid preview")?
        };
        if matches!(key, "emoji:cancel")
            || key.starts_with("emoji-cancel")
            || key.starts_with("gifemoji-cancel")
        {
            self.discord.api(Method::DELETE, &path, Value::Null).await?;
            return Ok(());
        }
        let set_status = |status: &str| {
            let body = json!({"content":preview(name,&prompt,status),"components":[],"allowed_mentions":{"parse":[]}});
            self.discord.api(Method::PATCH, &path, body)
        };
        if matches!(key, "emoji:save")
            || key.starts_with("emoji-save")
            || key.starts_with("gifemoji-save")
        {
            let status = match self.save_emoji(ch, name, url, animated).await {
                Ok(created) => {
                    let a = if animated { "a" } else { "" };
                    let label = if animated { " animated emoji" } else { "" };
                    format!("✅ Saved{label}! <{a}:{name}:{created}>")
                }
                Err(_) => format!(
                    "❌ Failed to save {}emoji",
                    if animated { "GIF " } else { "" }
                ),
            };
            set_status(&status).await?;
            return Ok(());
        }
        ensure!(modal || key == "emoji:reroll", "unknown action");
        let edit = field(data, "emoji-mode") == "edit";
        let text = if modal {
            field(data, "emoji-prompt")
        } else {
            &prompt
        };
        ensure!(!text.is_empty(), "missing prompt");
        let mut reroll = request(
            if animated {
                MediaKind::GifEmoji
            } else {
                MediaKind::Emoji
            },
            text,
        );
        reroll["emoji_name"] = json!(if modal {
            field(data, "emoji-name")
        } else {
            name
        });
        reroll["edit"] = json!(edit);
        if animated {
            for (k, n) in ["frames", "fps", "loop_delay"]
                .into_iter()
                .zip(gif_settings(field(data, "gif-settings")))
            {
                reroll["options"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!({"name":k,"value":n}));
            }
        }
        set_status(if edit {
            "🔄 Editing..."
        } else {
            "🔄 Rerolling..."
        })
        .await?;
        if let Err(e) = self
            .render_media(
                ch,
                &reroll,
                if edit { url } else { "" },
                Upload::Update(ch, id),
            )
            .await
        {
            set_status("❌ Failed to generate a new preview").await?;
            return Err(e);
        }
        Ok(())
    }

    async fn save_emoji(&self, ch: &str, name: &str, url: &str, animated: bool) -> Result<String> {
        let bytes = self.attachment(url).await?;
        ensure!(
            bytes.len() <= 256 * 1024 && !bytes.is_empty(),
            "invalid emoji attachment"
        );
        let path = format!("/guilds/{}/emojis", self.emoji_guild);
        let existing = self.discord.api(Method::GET, &path, Value::Null).await?;
        let same_type = existing
            .as_array()
            .context("expected emoji list")?
            .iter()
            .filter(|emoji| emoji["animated"].as_bool().unwrap_or_default() == animated);
        if same_type.clone().count() >= 50 {
            let oldest = same_type
                .min_by_key(|e| s(e, "id").parse::<u64>().unwrap_or(u64::MAX))
                .unwrap();
            let id: u64 = s(oldest, "id").parse()?;
            self.discord
                .api(Method::DELETE, &format!("{path}/{id}"), Value::Null)
                .await?;
            let _=self.discord.api(Method::POST,&format!("/channels/{ch}/messages"),
                json!({"content":format!("Purged old emoji `:{}:` to make room for a new one",s(oldest,"name"))})).await;
        }
        let mime = if animated { "gif" } else { "png" };
        let result=self.discord.api(Method::POST,&path,json!({"name":name,"image":format!("data:image/{mime};base64,{}",STANDARD.encode(bytes))})).await?;
        Ok(s(&result, "id").to_owned())
    }

    pub async fn reaction(&self, ch: &str, v: &Value) -> Result<()> {
        if v["emoji"]["name"] != "🤖" {
            return Ok(());
        }
        let id = s(v, "message_id");
        let progress = self.react(ch, id, "⏳").await.is_ok();
        let result = self.robot_preview(ch, id, s(v, "user_id")).await;
        if progress {
            let _ = self
                .discord
                .api(
                    Method::DELETE,
                    &format!("/channels/{ch}/messages/{id}/reactions/⏳/@me"),
                    Value::Null,
                )
                .await;
        }
        result
    }
    async fn robot_preview(&self, ch: &str, id: &str, actor: &str) -> Result<()> {
        let path = format!("/channels/{ch}/messages");
        let target = self
            .discord
            .api(Method::GET, &format!("{path}/{id}"), Value::Null)
            .await?;
        let before = self
            .discord
            .api(
                Method::GET,
                &format!("{path}?limit=5&before={id}"),
                Value::Null,
            )
            .await
            .unwrap_or_default();
        let mut lines = Vec::new();
        let mut images = Vec::new();
        let context = before
            .as_array()
            .into_iter()
            .flatten()
            .rev()
            .filter(|m| m["author"]["bot"] != true);
        for msg in context.chain([&target]) {
            let author = &msg["author"];
            let current = msg["id"] == id;
            let name = msg["member"]["nick"]
                .as_str()
                .filter(|_| current)
                .or_else(|| author["global_name"].as_str())
                .unwrap_or_else(|| s(author, "username"));
            let prefix = if current { "[TARGET MESSAGE] " } else { "" };
            lines.push(format!("{prefix}{name}: {}", s(msg, "content")));
            for file in msg["attachments"].as_array().into_iter().flatten() {
                if s(file, "content_type").starts_with("image/") {
                    images.push(s(file, "url").to_owned())
                }
            }
        }
        let mut system = ROBOT.to_owned();
        if !images.is_empty() {
            system.push_str("If images are present in the context, consider them when generating the emoji prompt.")
        }
        let schema = json!({"type":"object","required":["prompt"],"additionalProperties":false,"properties":{
            "prompt":{"type":"string","description":"A short image prompt (5-15 words) for the emoji to generate"}}});
        let result = self
            .structured(ch, id, &system, &lines.join("\n"), &images, schema)
            .await?;
        let mut data = request(MediaKind::Emoji, s(&result, "prompt"));
        data["references"] = json!(images);
        self.draw(ch, actor, &data, "").await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn round_trips_preview_name_and_multiline_prompt() {
        assert_eq!(
            parse_preview(&preview("cool_cat", "a cat in\nsunglasses", "")),
            Some(("cool_cat", "a cat in\nsunglasses".into()))
        );
    }
    #[test]
    fn ignores_preview_status_lines() {
        for status in ["🔄 Rerolling...", "✅ Saved! <:cool_cat:1>"] {
            assert_eq!(
                parse_preview(&preview("cool_cat", "a cat", status)),
                Some(("cool_cat", "a cat".into()))
            );
        }
    }
    #[test]
    fn rejects_non_previews() {
        assert!(parse_preview("Purged old emoji `:x:`").is_none())
    }
    #[test]
    fn reads_gif_button() {
        assert_eq!(gif_button("gifemoji-reroll-30.8.2"), [30, 8, 2]);
    }
    #[test]
    fn defaults_for_older_ids() {
        assert_eq!(
            gif_button("gifemoji-reroll-1733750000000-abc1234"),
            [25, 12, 0]
        );
    }
    #[test]
    fn accepts_only_in_range_fields() {
        assert_eq!(gif_settings("40, 15, 3"), [40, 15, 3]);
        assert_eq!(gif_settings("1,99,-1"), [25, 12, 0]);
        assert_eq!(gif_settings("nonsense"), [25, 12, 0]);
        assert_eq!(gif_settings("50,99,4"), [50, 12, 4]);
    }
    #[test]
    fn prompt_chain_joins_edits() {
        assert_eq!(
            prompt_chain("a cat", "give it a hat"),
            "a cat → give it a hat"
        )
    }
    #[test]
    fn prompt_chain_drops_oldest() {
        let prior = format!("{} → {}", "x".repeat(600), "y".repeat(600));
        let formatted = prompt_chain(&prior, "latest");
        assert!(
            formatted.len() <= 1024 && formatted.starts_with('y') && formatted.ends_with("latest")
        );
    }
}
