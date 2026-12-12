use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::Method;
use std::io::Cursor;
use tokio::{fs, process::Command};

fn opt<'a>(data: &'a Value, key: &str) -> &'a Value {
    data["options"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|o| o["name"] == key)
        .map(|o| &o["value"])
        .unwrap_or(&Value::Null)
}
fn image_input(bytes: &[u8]) -> Result<Value> {
    ensure!(bytes.len() <= 10_000_000, "reference too large");
    let format = image::guess_format(bytes)?;
    ensure!(
        matches!(
            format,
            image::ImageFormat::Png | image::ImageFormat::Jpeg | image::ImageFormat::WebP
        ),
        "unsupported image"
    );
    Ok(json!({"type":"image","mime_type":format.to_mime_type(),"data":STANDARD.encode(bytes)}))
}
fn output<'a>(response: &'a Value, kind: &str) -> Option<&'a Value> {
    response["steps"]
        .as_array()?
        .iter()
        .rev()
        .filter(|step| step["type"] == "model_output")
        .flat_map(|step| step["content"].as_array().into_iter().flatten())
        .find(|x| x["type"] == kind)
}
async fn gif(video: &[u8], data: &Value, emoji: bool) -> Result<Vec<u8>> {
    let dir = tempfile::tempdir()?;
    let fps = opt(data, "fps").as_u64().unwrap_or(12).clamp(1, 20);
    let frames = opt(data, "frames").as_u64().unwrap_or(25).clamp(2, 60);
    let delay = opt(data, "loop_delay").as_u64().unwrap_or_default().min(30);
    fs::write(dir.path().join("input.mp4"), video).await?;
    for size in if emoji {
        &[128, 96, 64][..]
    } else {
        &[480, 320][..]
    } {
        let filter = format!(
            "fps={fps},scale={size}:{size}:force_original_aspect_ratio=decrease:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse"
        );
        let status = tokio::time::timeout(
            Duration::from_secs(40),
            Command::new("ffmpeg")
                .kill_on_drop(true)
                .current_dir(dir.path())
                .args([
                    "-nostdin",
                    "-v",
                    "error",
                    "-y",
                    "-i",
                    "input.mp4",
                    "-filter_complex",
                    &filter,
                    "-frames:v",
                    &frames.to_string(),
                    "-final_delay",
                    &((delay + 1) * 100 / fps).to_string(),
                    "-loop",
                    "0",
                    "out.gif",
                ])
                .status(),
        )
        .await??;
        ensure!(status.success(), "GIF encoding failed");
        let bytes = fs::read(dir.path().join("out.gif")).await?;
        if bytes.len() <= if emoji { 256 * 1024 } else { 10_000_000 } {
            return Ok(bytes);
        }
    }
    anyhow::bail!("animation too large")
}
impl Bot {
    fn bucket(&self, method: Method, path: &str) -> Result<reqwest::RequestBuilder> {
        let key = required("SUPABASE_SERVICE_ROLE_KEY")?;
        Ok(self
            .http
            .request(
                method,
                format!("{}/storage/v1/object/{path}", required("SUPABASE_URL")?),
            )
            .bearer_auth(&key)
            .header("apikey", key))
    }
    async fn references(&self, prompt: &str) -> Result<Vec<Value>> {
        // Metadata and bytes stay in the existing private Storage bucket.
        let list = |prefix: &str| -> Result<_> {
            Ok(self
                .bucket(Method::POST, "list/reference-images")?
                .json(&json!({"prefix":prefix,"limit":128})))
        };
        let folders = list("")?
            .send()
            .await?
            .error_for_status()?
            .json::<Vec<Value>>()
            .await?;
        let words = prompt.to_lowercase();
        let mut parts = Vec::new();
        for folder in folders.iter().filter(|f| f["id"].is_null()) {
            let name = s(folder, "name");
            if !valid_name(name) {
                continue;
            }
            if !words.contains(&name.to_lowercase()) {
                let aliases = self
                    .bucket(
                        Method::GET,
                        &format!("reference-images/{name}/aliases.json"),
                    )?
                    .send()
                    .await?;
                if !aliases.status().is_success()
                    || !aliases
                        .json::<Vec<String>>()
                        .await
                        .unwrap_or_default()
                        .iter()
                        .any(|a| !a.is_empty() && words.contains(&a.to_lowercase()))
                {
                    continue;
                }
            }
            let images = list(name)?
                .send()
                .await?
                .error_for_status()?
                .json::<Vec<Value>>()
                .await?;
            for file in images
                .iter()
                .map(|f| s(f, "name"))
                .filter(|f| !f.contains('/') && *f != "aliases.json" && f.contains('.'))
                .take(2)
            {
                let bytes = self
                    .bucket(Method::GET, &format!("reference-images/{name}/{file}"))?
                    .send()
                    .await?
                    .error_for_status()?
                    .bytes()
                    .await?;
                if let Ok(img) = image_input(&bytes) {
                    parts.push(json!({"type":"text","text":format!("Reference for {name}")}));
                    parts.push(img);
                }
                if parts.len() >= 8 {
                    return Ok(parts);
                }
            }
        }
        Ok(parts)
    }
    async fn attachment(&self, url: &str) -> Result<Vec<u8>> {
        ensure!(
            url.starts_with("https://cdn.discordapp.com/")
                || url.starts_with("https://media.discordapp.net/")
                || (self.test
                    && url.starts_with(&format!("{}/attachments/", required("FAKECORD_URL")?))),
            "invalid attachment"
        );
        let mut res = self.http.get(url).send().await?.error_for_status()?;
        let mut bytes = vec![];
        while let Some(chunk) = res.chunk().await? {
            ensure!(
                bytes.len() + chunk.len() <= 10_000_000,
                "reference too large"
            );
            bytes.extend(chunk);
        }
        Ok(bytes)
    }
    async fn gemini(
        &self,
        mut input: Vec<Value>,
        prompt: &str,
        video: bool,
        emoji: bool,
        ratio: &str,
    ) -> Result<Vec<u8>> {
        let base = if self.test {
            format!("{}/interactions", required("FAKECORD_URL")?)
        } else {
            "https://generativelanguage.googleapis.com/v1beta/interactions".into()
        };
        let key = if self.test {
            "test".into()
        } else {
            required("GOOGLE_API_KEY")?
        };
        let prompt = if emoji {
            format!("One bold, legible Discord emoji, centered on a simple background. {prompt}")
        } else {
            prompt.to_string()
        };
        input.push(json!({"type":"text","text":prompt}));
        let body = if video {
            json!({"model":env_or("VIDEO_MODEL","gemini-omni-1.2-flash"),"input":input,"response_format":{"type":"video","aspect_ratio":ratio,"duration":"5s"}})
        } else {
            json!({"model":env_or("IMAGE_MODEL","gemini-nano-banana-3"),"input":input,"response_format":{"type":"image","aspect_ratio":"1:1","image_size":"1K","mime_type":if emoji{"image/png"}else{"image/jpeg"},"background":if emoji{"transparent"}else{"opaque"}},"generation_config":{"thinking_level":"minimal"}})
        };
        let mut result = self
            .http
            .post(&base)
            .header("x-goog-api-key", &key)
            .json(&body)
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        for _ in 0..120 {
            if result["status"] != "in_progress" {
                break;
            }
            tokio::time::sleep(Duration::from_secs(5)).await;
            result = self
                .http
                .get(format!("{base}/{}", s(&result, "id")))
                .header("x-goog-api-key", &key)
                .send()
                .await?
                .error_for_status()?
                .json()
                .await?;
        }
        let media =
            output(&result, if video { "video" } else { "image" }).context("no Gemini output")?;
        if let Some(data) = media["data"].as_str() {
            return Ok(STANDARD.decode(data)?);
        }
        let url = reqwest::Url::parse(s(media, "uri"))?;
        ensure!(
            url.scheme() == "https" && url.host_str() == Some("generativelanguage.googleapis.com"),
            "unexpected download host"
        );
        Ok(reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(90))
            .build()?
            .get(url)
            .header("x-goog-api-key", key)
            .send()
            .await?
            .error_for_status()?
            .bytes()
            .await?
            .to_vec())
    }
    pub fn image_request(&self, kind: &str, prompt: &str, source: &Value) -> Value {
        let mut data = request(kind, prompt);
        if source["author"]["id"] == self.discord.id {
            data["previous_prompt"] = source["attachments"][0]["description"].clone();
        }
        data
    }
    pub async fn draw(&self, ch: &str, actor: &str, data: &Value, url: &str) -> Result<Value> {
        let kind = s(data, "name");
        let prompt = opt(data, "prompt").as_str().context("missing prompt")?;
        let emoji = kind.ends_with("emoji");
        let video = matches!(kind, "video" | "gif" | "gifemoji");
        let mut parts = if ch == self.home {
            self.references(prompt).await.unwrap_or_else(|_| {
                log(40, "reference lookup failed", json!({}));
                vec![]
            })
        } else {
            vec![]
        };
        if !url.is_empty() {
            parts.push(image_input(&self.attachment(url).await?)?);
        }
        let ratio = opt(data, "aspect_ratio").as_str().unwrap_or("16:9");
        let bytes = self.gemini(parts, prompt, video, emoji, ratio).await?;
        let (ext, bytes) = match kind {
            "gif" | "gifemoji" => ("gif", gif(&bytes, data, emoji).await?),
            "emoji" => {
                let mut png = Cursor::new(Vec::new());
                image::load_from_memory(&bytes)?
                    .thumbnail(128, 128)
                    .write_to(&mut png, image::ImageFormat::Png)?;
                ("png", png.into_inner())
            }
            "video" => ("mp4", bytes),
            _ => ("jpg", bytes),
        };
        ensure!(bytes.len() <= 10_000_000, "output too large for Discord");
        let components = if emoji {
            json!([{"type":1,"components":[
            {"type":2,"style":3,"label":"Save","custom_id":"emoji:save"},
            {"type":2,"style":1,"label":"Reroll","custom_id":"emoji:reroll"},
            {"type":2,"style":2,"label":"Cancel","custom_id":"emoji:cancel"}]}])
        } else if kind == "img" {
            json!([{"type":1,"components":[{"type":2,"style":2,"label":"Edit","custom_id":"image:edit"}]}])
        } else {
            json!([])
        };
        let destination;
        let ch = if emoji && self.emoji_guild != self.guild {
            ensure!(!actor.is_empty(), "missing requester");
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
            destination = s(general, "id").to_owned();
            &destination
        } else {
            ch
        };
        let encoded = emoji.then(|| STANDARD.encode(&bytes));
        let posted = self
            .discord
            .upload(
                ch,
                &format!("samebot.{ext}"),
                bytes,
                s(data, "caption"),
                &prompt_chain(s(data, "previous_prompt"), prompt),
                components,
            )
            .await?;
        if let Some(encoded) = encoded {
            let name = prompt
                .chars()
                .filter(char::is_ascii_alphanumeric)
                .take(22)
                .collect::<String>()
                .to_lowercase();
            let asset = json!({"actor":actor,"data":data,"url":url,"name":format!("sb_{name}"),"image":format!("data:image/{ext};base64,{encoded}")});
            sqlx::query("insert into samebot.assets values($1,$2,now())")
                .bind(s(&posted, "id"))
                .bind(asset)
                .execute(&self.db)
                .await?;
        }
        Ok(json!({"posted":posted["id"]}))
    }
    pub async fn media(&self, ch: &str, actor: &str, v: &Value) -> Result<String> {
        let data = &v["data"];
        let button = s(data, "custom_id");
        if let Some(id) = button.strip_prefix("image:submit:") {
            let id: u64 = id.parse()?;
            let original = self
                .discord
                .api(
                    Method::GET,
                    &format!("/channels/{ch}/messages/{id}"),
                    Value::Null,
                )
                .await?;
            ensure!(
                original["author"]["id"] == self.discord.id,
                "invalid source"
            );
            let prompt = s(&data["components"][0]["components"][0], "value");
            let url = s(&original["attachments"][0], "url");
            ensure!(
                !url.is_empty() && !prompt.is_empty(),
                "missing image or prompt"
            );
            // The modal is private. Chat edits already have a visible request.
            let mut edit = self.image_request("img", prompt, &original);
            edit["caption"] = json!(prompt);
            self.draw(ch, actor, &edit, url).await?;
            return Ok("posted the edit".into());
        }
        if button.starts_with("emoji:") {
            let id = s(&v["message"], "id");
            let asset: Option<Value> = sqlx::query_scalar(
                "select data from samebot.assets where id=$1 and created>now()-interval '1 day'",
            )
            .bind(id)
            .fetch_optional(&self.db)
            .await?;
            let Some(asset) = asset else {
                return Ok("preview expired".into());
            };
            if asset["actor"] != actor {
                return Ok("only the requester can change this preview".into());
            }
            match button {
                "emoji:save" => {
                    self.discord
                        .api(
                            Method::POST,
                            &format!("/guilds/{}/emojis", self.emoji_guild),
                            json!({"name":asset["name"],"image":asset["image"]}),
                        )
                        .await?;
                }
                "emoji:reroll" => {
                    self.draw(ch, actor, &asset["data"], s(&asset, "url"))
                        .await?;
                }
                "emoji:cancel" => {}
                _ => anyhow::bail!("unknown action"),
            }
            sqlx::query("delete from samebot.assets where id=$1")
                .bind(id)
                .execute(&self.db)
                .await?;
            self.discord.api(Method::PATCH,&format!("/channels/{ch}/messages/{id}"),json!({"components":[],"content":if button=="emoji:save"{format!("saved :{}:",s(&asset,"name"))}else{"discarded".into()}})).await?;
            return Ok("done".into());
        }
        let upload = data["name"] == "rememberimage";
        let file = opt(data, if upload { "image" } else { "reference" })
            .as_str()
            .unwrap_or("");
        let url = s(&data["resolved"]["attachments"][file], "url");
        if upload {
            ensure!(ch == self.home, "use the main channel");
            let name = opt(data, "name")
                .as_str()
                .unwrap_or_default()
                .to_lowercase();
            ensure!(valid_name(&name), "invalid name");
            let bytes = self.attachment(url).await?;
            let mime = image_input(&bytes)?;
            let format = s(&mime, "mime_type");
            self.bucket(
                Method::POST,
                &format!("reference-images/{name}/{}.{}", s(v, "id"), &format[6..]),
            )?
            .header("content-type", format)
            .body(bytes)
            .send()
            .await?
            .error_for_status()?;
            return Ok(format!("remembered {name}"));
        }
        self.draw(ch, actor, data, url).await?;
        Ok("posted".into())
    }
    pub async fn reaction(&self, ch: &str, v: &Value) -> Result<()> {
        let emoji = &v["emoji"];
        let name = s(emoji, "name");
        let id = s(v, "message_id");
        if name == "🤖" {
            let message = self
                .discord
                .api(
                    Method::GET,
                    &format!("/channels/{ch}/messages/{id}"),
                    Value::Null,
                )
                .await?;
            self.draw(
                ch,
                s(v, "user_id"),
                &self.image_request("emoji", s(&message, "content"), &message),
                s(&message["attachments"][0], "url"),
            )
            .await?;
        }
        Ok(())
    }
}
pub fn request(kind: &str, prompt: &str) -> Value {
    json!({"name":kind,"options":[{"name":"prompt","value":prompt}]})
}
fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | ' '))
}

// Keep whole recent edit steps. Discord counts UTF-16 code units.
fn prompt_chain(previous: &str, prompt: &str) -> String {
    const SEP: &str = " → ";
    let mut parts: Vec<_> = previous
        .split(SEP)
        .chain([prompt])
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .collect();
    while parts.len() > 1 && parts.join(SEP).encode_utf16().count() > 1024 {
        parts.remove(0);
    }
    let mut length = 0;
    parts
        .join(SEP)
        .chars()
        .take_while(|c| {
            length += c.len_utf16();
            length <= 1024
        })
        .collect()
}

#[test]
fn newest_prompts_fit_discord_alt_text() {
    assert_eq!(prompt_chain("bird → sun", "hat"), "bird → sun → hat");
    assert_eq!(
        prompt_chain(&format!("{} → sun", "a".repeat(1018)), "hat"),
        "sun → hat"
    );
    assert_eq!(prompt_chain("bird", &"🐈".repeat(513)), "🐈".repeat(512));
}
