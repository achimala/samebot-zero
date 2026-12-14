//! Discord owns the visible image, prompt history, preview state and reroll settings.
use super::*;
use crate::discord::{Discord, Upload, truncate};

#[derive(Debug)]
struct PostPreview;
impl std::fmt::Display for PostPreview {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("failed to post preview")
    }
}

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
fn preview_buttons(data: &Request) -> Value {
    let kind = if data.kind == MediaKind::GifEmoji {
        "gifemoji"
    } else {
        "emoji"
    };
    let mut reroll = format!("{kind}-reroll");
    if data.kind == MediaKind::GifEmoji {
        let [frames, fps, delay] = [data.frames, data.fps, data.loop_delay];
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
    pub fn reroll_modal(msg: &wire::Message, key: &str) -> Option<Value> {
        let gif = key.starts_with("gifemoji-reroll");
        if !(gif || key.starts_with("emoji-reroll")) {
            return None;
        }
        let (name, prompt) = parse_preview(msg.content.as_str())?;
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
        Some(json!({"custom_id":format!("{kind}-reroll-modal-{}",msg.id),
            "title":if gif{"Reroll GIF Emoji"}else{"Reroll Emoji"},"components":components}))
    }
}

fn field<'a>(data: &'a wire::Command, id: &str) -> &'a str {
    data.components
        .iter()
        .filter_map(|row| row.component.as_ref().or_else(|| row.components.first()))
        .find(|c| c.custom_id.as_deref() == Some(id))
        .and_then(|c| c.value.as_ref().or_else(|| c.values.first()))
        .map_or("", String::as_str)
}
impl Bot {
    pub fn image_request(
        &self,
        kind: MediaKind,
        prompt: &str,
        source: Option<&wire::Message>,
    ) -> Request {
        let mut data = request(kind, prompt);
        if let Some(source) = source
            && source.author.id == self.discord.id
            && let Some(image) = discord::image_attachment(source)
        {
            data.previous_prompt = image.description.clone().unwrap_or_default();
        }
        data
    }

    async fn emoji_channel(&self) -> Result<String> {
        #[derive(Deserialize)]
        struct Channel {
            id: String,
            name: String,
            #[serde(rename = "type")]
            kind: u8,
        }
        let channels: Vec<Channel> = self
            .discord
            .get(&format!("/guilds/{}/channels", self.emoji_guild))
            .await?;
        Ok(channels
            .into_iter()
            .find(|x| x.name == "general" && x.kind == 0)
            .context("missing emoji channel")?
            .id)
    }

    pub async fn draw(&self, ch: &str, data: &Request, url: &str) -> Result<Value> {
        let target = match data.placeholder.as_deref() {
            None => Upload::Post(ch),
            Some(id) => Upload::Update(ch, id),
        };
        self.render_media(ch, data, url, target).await
    }

    // The gateway ignores our own messages. Record only the public post in its
    // original channel; emoji previews belong to the separate emoji server.
    pub async fn record_media(&self, ch: &str, message: &Value) {
        if let Err(e) = async {
            self.record_message(ch, &wire::Message::deserialize(message)?)
                .await
        }
        .await
        {
            log(Log::ImageHistoryFailed, json!({"error": e.to_string()}));
        }
    }

    async fn render_media(
        &self,
        ch: &str,
        data: &Request,
        url: &str,
        target: Upload<'_>,
    ) -> Result<Value> {
        let kind = data.kind;
        let prompt = data.prompt.as_str();
        let posted = if kind.emoji() {
            let name = async {
                if let Some(name) = data.emoji_name.as_deref() {
                    return Ok(sanitize(name));
                }
                #[derive(serde::Deserialize, schemars::JsonSchema)]
                struct EmojiName {
                    /// 2-32 lowercase alphanumeric characters or underscores, starting with a letter.
                    name: String,
                }
                let generated: EmojiName = self
                    .structured(ch, &format!("emoji-name-{ch}"), NAME, prompt, &[])
                    .await?;
                Ok::<_, anyhow::Error>(sanitize(&generated.name))
            };
            let (name, (ext, bytes)) = tokio::try_join!(name, self.generate(ch, data, url))?;
            let general;
            let dest = match target {
                Upload::Update(..) => target,
                _ => {
                    general = self.emoji_channel().await.context(PostPreview)?;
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
                .context(PostPreview)?
        } else {
            let (ext, bytes) = self.generate(ch, data, url).await?;
            let scrapbook = data.scrapbook;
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
                    &data.caption,
                    &prompt_chain(&data.previous_prompt, prompt),
                    components,
                )
                .await?;
            self.record_media(ch, &message).await;
            message
        };
        Ok(json!({"posted":wire::Id::deserialize(posted)?.id}))
    }

    pub async fn media(&self, ch: &str, v: &wire::Interaction) -> Result<Option<String>> {
        let data = &v.data;
        let key = data.custom_id.as_str();
        if let Some(id) = key
            .strip_prefix("image:submit:")
            .or_else(|| key.strip_prefix("scrapbook:submit:"))
            .or_else(|| key.strip_prefix("img-edit-modal-"))
            .or_else(|| key.strip_prefix("scrapbook-edit-modal-"))
        {
            let Some(original) = self.source_message(ch, id).await? else {
                return Ok(Some("Couldn't find the original image to edit.".into()));
            };
            let Some(file) = discord::image_attachment(&original)
                .filter(|_| original.author.id == self.discord.id)
            else {
                return Ok(Some("Couldn't find the original image to edit.".into()));
            };
            let prompt = field(
                data,
                if key.contains("-edit-modal-") {
                    "edit-prompt"
                } else {
                    "prompt"
                },
            );
            let url = file.url.as_str();
            ensure!(
                !url.is_empty() && !prompt.is_empty(),
                "missing image or prompt"
            );
            let mut edit = self.image_request(MediaKind::Img, prompt, Some(&original));
            if key.starts_with("scrapbook") {
                edit.aspect_ratio = Some(Aspect::Wide);
                edit.scrapbook = true;
            }
            // Private Edit requests are visible on the resulting image. Chat requests already are public.
            edit.caption = prompt.into();
            if optional(Log::MediaGenerationFailed, self.draw(ch, &edit, url).await).is_none() {
                return Ok(Some("Failed to edit image. Please try again.".into()));
            }
        } else if discord::emoji_action(key) {
            self.preview_action(ch, v).await?;
        } else {
            use wire::OptionValue::*;
            let upload = data.name == Some(wire::CommandName::RememberImage);
            let mut file = None;
            let mut label = None;
            let mut prompt = None;
            for option in &data.options {
                match option {
                    Image(id) if upload => file = Some(id),
                    Reference(id) if !upload => file = Some(id),
                    Name(n) => label = Some(n),
                    Prompt(p) => prompt = Some(p),
                    _ => {}
                }
            }
            let url = file
                .and_then(|id| data.resolved.as_ref()?.attachments.get(id))
                .filter(|a| a.image())
                .map_or("", |a| a.url.as_str());
            if upload {
                if ch != self.home || v.guild_id != self.guild {
                    return Ok(Some(
                        "Use the main channel to add a shared reference image.".into(),
                    ));
                }
                if url.is_empty() {
                    return Ok(Some("Please provide a valid image file".into()));
                }
                return self
                    .remember_image(label.context("missing image name")?, url, &v.id)
                    .await
                    .map(Some);
            }
            let Some(wire::CommandName::Media(kind)) = data.name else {
                anyhow::bail!("unknown command")
            };
            let mut data_request = request(kind, prompt.context("missing prompt")?);
            for option in &data.options {
                match option {
                    Frames(n) => data_request.frames = Some(*n),
                    Fps(n) => data_request.fps = Some(*n),
                    LoopDelay(n) => data_request.loop_delay = Some(*n),
                    AspectRatio(r) => data_request.aspect_ratio = Some(*r),
                    _ => {}
                }
            }
            let data = &data_request;
            if data.kind.emoji() {
                if v.guild_id.is_empty() {
                    return Ok(Some("This command can only be used in a server".into()));
                }
                let label = if kind == MediaKind::GifEmoji {
                    "GIF emoji"
                } else {
                    "Emoji"
                };
                if let Err(error) = self.draw(ch, data, url).await {
                    log(
                        Log::MediaGenerationFailed,
                        json!({"error":reason(&error),"kind":kind}),
                    );
                    let action = if error.is::<PostPreview>() {
                        "post"
                    } else {
                        "generate"
                    };
                    let name = if kind == MediaKind::GifEmoji {
                        "GIF emoji"
                    } else {
                        "emoji"
                    };
                    return Ok(Some(format!("Failed to {action} {name} preview")));
                }
                return Ok(Some(format!(
                    "{label} preview posted! Check #general in the emoji server to save or reroll."
                )));
            }
            let failure = match kind {
                MediaKind::Img => "couldn't draw that, sorry",
                MediaKind::Gif => "Failed to generate GIF",
                MediaKind::Video => "Failed to generate video",
                _ => anyhow::bail!("unknown command"),
            };
            return Ok(
                match self.render_media(ch, data, url, Upload::Reply(v)).await {
                    Ok(_) => None,
                    Err(e) => {
                        log(
                            Log::MediaGenerationFailed,
                            json!({"error":reason(&e),"kind":kind}),
                        );
                        Some(failure.into())
                    }
                },
            );
        }
        self.discord
            .api(Method::DELETE, &self.discord.original(v), Value::Null)
            .await?;
        Ok(None)
    }

    async fn preview_action(&self, ch: &str, v: &wire::Interaction) -> Result<()> {
        let data = &v.data;
        let key = data.custom_id.as_str();
        let modal = key.contains("-reroll-modal-");
        let id = if modal {
            key.rsplit('-').next().unwrap_or_default()
        } else {
            &v.message.as_ref().context("missing preview")?.id
        };
        let _: u64 = id.parse()?;
        let path = format!("/channels/{ch}/messages/{id}");
        // Always re-read the preview. A second queued click can arrive after Save or Cancel.
        let msg: wire::Message = self.discord.get(&path).await?;
        let buttons = &msg
            .components
            .first()
            .context("preview no longer active")?
            .components;
        ensure!(
            msg.author.id == self.discord.id
                && buttons.iter().any(|button| {
                    let existing = button.custom_id.as_deref().unwrap_or_default();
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
        let source = msg
            .attachments
            .first()
            .context("missing preview attachment")?;
        let animated = source.filename.ends_with(".gif");
        let url = source.url.as_str();
        // The first Rust deployment put names only in Postgres. Existing buttons can
        // consume those previews until expiry. New previews are entirely in Discord.
        #[derive(Deserialize)]
        struct Legacy {
            actor: String,
            name: String,
        }
        let legacy;
        let (name, prompt) = if key.starts_with("emoji:") {
            let raw = sqlx::query_scalar!("select data from samebot.assets where id=$1", id)
                .fetch_one(&self.db)
                .await?;
            legacy = Legacy::deserialize(raw)?;
            ensure!(legacy.actor == v.actor()?.id, "wrong requester");
            (
                legacy.name.as_str(),
                source.description.clone().unwrap_or_default(),
            )
        } else {
            parse_preview(&msg.content).context("invalid preview")?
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
            let status = match optional(
                Log::EmojiSaveFailed,
                self.save_emoji(ch, name, url, animated).await,
            ) {
                Some(created) => {
                    let a = if animated { "a" } else { "" };
                    let label = if animated { " animated emoji" } else { "" };
                    format!("✅ Saved{label}! <{a}:{name}:{created}>")
                }
                None => format!(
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
        reroll.emoji_name = Some(
            if modal {
                field(data, "emoji-name")
            } else {
                name
            }
            .into(),
        );
        reroll.edit = edit;
        if animated {
            [reroll.frames, reroll.fps, reroll.loop_delay] =
                gif_settings(field(data, "gif-settings")).map(Some);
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
        let existing: Vec<wire::Emoji> = self.discord.get(&path).await?;
        let same_type = existing.iter().filter(|emoji| emoji.animated == animated);
        if same_type.clone().count() >= 50 {
            let oldest = same_type
                .min_by_key(|e| e.id.parse::<u64>().unwrap_or(u64::MAX))
                .unwrap();
            let id: u64 = oldest.id.parse()?;
            self.discord
                .api(Method::DELETE, &format!("{path}/{id}"), Value::Null)
                .await?;
            optional(Log::EmojiNotificationFailed,self.discord.api(Method::POST,&format!("/channels/{ch}/messages"),
                json!({"content":format!("Purged old emoji `:{}:` to make room for a new one",oldest.name)})).await);
        }
        let mime = if animated { "gif" } else { "png" };
        let result=self.discord.api(Method::POST,&path,json!({"name":name,"image":format!("data:image/{mime};base64,{}",STANDARD.encode(bytes))})).await?;
        Ok(wire::Id::deserialize(result)?.id)
    }

    pub async fn reaction(&self, ch: &str, v: &wire::Reaction) -> Result<()> {
        if v.emoji.name.as_deref() != Some("🤖") {
            return Ok(());
        }
        let id = v.message_id.as_str();
        let progress = optional(Log::ReactionFailed, self.react(ch, id, "⏳").await).is_some();
        let result = self.robot_preview(ch, id).await;
        if progress {
            optional(
                Log::ReactionCleanupFailed,
                self.discord
                    .api(
                        Method::DELETE,
                        &format!("/channels/{ch}/messages/{id}/reactions/⏳/@me"),
                        Value::Null,
                    )
                    .await,
            );
        }
        result
    }
    async fn robot_preview(&self, ch: &str, id: &str) -> Result<()> {
        let path = format!("/channels/{ch}/messages");
        let target: wire::Message = self.discord.get(&format!("{path}/{id}")).await?;
        let before: Vec<wire::Message> = self
            .discord
            .get(&format!("{path}?limit=5&before={id}"))
            .await
            .unwrap_or_default();
        let mut lines = vec![];
        let mut images = vec![];
        let context = before.iter().rev().filter(|m| !m.author.bot);
        for msg in context.chain([&target]) {
            let current = msg.id == id;
            let name = msg
                .member
                .as_ref()
                .and_then(|m| m.nick.as_deref())
                .filter(|_| current)
                .unwrap_or_else(|| msg.author.display());
            let prefix = if current { "[TARGET MESSAGE] " } else { "" };
            lines.push(format!("{prefix}{name}: {}", msg.content.as_str()));
            for file in &msg.attachments {
                if file.image() {
                    images.push(file.url.as_str().to_owned())
                }
            }
        }
        let mut system = ROBOT.to_owned();
        if !images.is_empty() {
            system.push_str("If images are present in the context, consider them when generating the emoji prompt.")
        }
        #[derive(serde::Deserialize, schemars::JsonSchema)]
        struct EmojiPrompt {
            /// A short image prompt (5-15 words).
            prompt: String,
        }
        let result: EmojiPrompt = self
            .structured(ch, id, &system, &lines.join("\n"), &images)
            .await?;
        let mut data = request(MediaKind::Emoji, &result.prompt);
        data.references = images;
        self.draw(ch, &data, "").await?;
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
