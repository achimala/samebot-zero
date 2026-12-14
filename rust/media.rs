use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::Method;
use std::io::Cursor;
mod controls;
mod finish;
mod prompt;
mod references;
use contract::MediaKind;
use finish::Gif;
pub use references::Subjects;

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
    if format == image::ImageFormat::Gif {
        // For editing an animated emoji, pass Gemini the first frame.
        let mut png = Cursor::new(Vec::new());
        image::load_from_memory(bytes)?.write_to(&mut png, image::ImageFormat::Png)?;
        return image_input(png.get_ref());
    }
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
    if response["status"]
        .as_str()
        .is_some_and(|status| status != "completed")
    {
        return None;
    }
    response["steps"]
        .as_array()?
        .iter()
        .rev()
        .filter(|step| step["type"] == "model_output")
        .flat_map(|step| step["content"].as_array().into_iter().flatten())
        .find(|x| x["type"] == kind)
}

async fn limited_bytes(response: reqwest::Response) -> Result<Vec<u8>> {
    let mut res = response.error_for_status()?;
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

struct Spec<'a> {
    kind: MediaKind,
    prompt: &'a str,
    ratio: &'a str,
    quality: bool,
    transparent: bool,
    gif: Option<Gif>,
}
impl<'a> Spec<'a> {
    fn new(data: &'a Value) -> Result<Self> {
        let kind: MediaKind = serde_json::from_value(data["name"].clone())?;
        let requested = data["aspect_ratio"]
            .as_str()
            .or_else(|| opt(data, "aspect_ratio").as_str())
            .unwrap_or_default();
        let ratio = match kind {
            MediaKind::Img
                if matches!(
                    requested,
                    "2:3" | "3:2" | "3:4" | "4:3" | "9:16" | "16:9" | "21:9"
                ) =>
            {
                requested
            }
            MediaKind::Img | MediaKind::Emoji => "1:1",
            _ if requested == "9:16" => "9:16",
            _ => "16:9",
        };
        Ok(Self {
            kind,
            prompt: opt(data, "prompt").as_str().context("missing prompt")?,
            ratio,
            quality: data["quality"] == true,
            transparent: data["transparent"]
                .as_bool()
                .unwrap_or_else(|| kind.emoji()),
            gif: kind.animated().then(|| Gif::new(data)),
        })
    }

    fn body(&self, inputs: prompt::Inputs) -> Value {
        let parts = inputs.parts(self.kind, self.prompt, self.transparent);
        let mut body = json!({});
        if self.kind == MediaKind::Video || self.gif.is_some() {
            body["model"] = env_or("VIDEO_MODEL", "gemini-omni-1.2-flash").into();
            let mut format = json!({"type":"video","aspect_ratio":self.ratio});
            if let Some(gif) = self.gif {
                format["duration"] = format!("{}s", gif.seconds()).into();
                format["resolution"] = "360p".into();
            }
            if parts.len() > 1 {
                let task = if parts.len() == 2 {
                    "image_to_video"
                } else {
                    "reference_to_video"
                };
                body["generation_config"] = json!({"video_config":{"task":task}});
            }
            body["response_format"] = format;
        } else {
            body["model"] = env_or("IMAGE_MODEL", "gemini-nano-banana-3").into();
            body["response_format"] = json!({
                "type":"image","aspect_ratio":self.ratio,
                "image_size":if self.quality {"2K"}else{"1K"},
                "mime_type":if self.transparent {"image/png"} else {"image/jpeg"},
                "background":if self.transparent {"transparent"}else{"opaque"}
            });
            body["generation_config"] =
                json!({"thinking_level":if self.quality {"high"}else{"minimal"}});
        }
        body["input"] = Value::Array(parts);
        body
    }

    async fn finish(&self, bytes: Vec<u8>) -> Result<(&'static str, Vec<u8>)> {
        if let Some(gif) = self.gif {
            return Ok((
                "gif",
                gif.encode(bytes, self.transparent, self.kind == MediaKind::GifEmoji)
                    .await?,
            ));
        }
        Ok(match self.kind {
            MediaKind::Emoji => (
                "png",
                tokio::task::spawn_blocking(move || finish::emoji(&bytes)).await??,
            ),
            MediaKind::Video => ("mp4", bytes),
            _ => match image::guess_format(&bytes)? {
                image::ImageFormat::Png => ("png", bytes),
                image::ImageFormat::Jpeg => ("jpg", bytes),
                _ => anyhow::bail!("unexpected Gemini image format"),
            },
        })
    }
}

impl Bot {
    pub async fn still(
        &self,
        prompt: &str,
        ratio: &str,
        quality: bool,
    ) -> Result<(&'static str, Vec<u8>)> {
        let mut data = request(MediaKind::Img, prompt);
        data["quality"] = quality.into();
        data["aspect_ratio"] = ratio.into();
        self.generate(&self.home, &data, "").await
    }

    pub async fn generate(
        &self,
        ch: &str,
        data: &Value,
        url: &str,
    ) -> Result<(&'static str, Vec<u8>)> {
        let spec = Spec::new(data)?;
        let mut inputs = prompt::Inputs::default();
        let mut urls = vec![];
        if !url.is_empty() {
            if data["edit"]
                .as_bool()
                .unwrap_or(spec.kind == MediaKind::Img)
            {
                inputs.edit = Some(image_input(&self.attachment(url).await?)?);
            } else {
                urls.push(url)
            }
        }
        if ch == self.home {
            inputs.subjects = self
                .references(spec.prompt, &data["subjects"])
                .await
                .unwrap_or_else(|_| {
                    log(40, "reference lookup failed", json!({}));
                    vec![]
                });
        }
        urls.extend(
            data["references"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str),
        );
        let slots = inputs.reference_slots();
        // Ignore expired attachments before applying the model's limit.
        for url in urls.into_iter().rev() {
            if inputs.references.len() == slots {
                break;
            }
            if let Ok(bytes) = self.attachment(url).await
                && let Ok(image) = image_input(&bytes)
            {
                inputs.references.push(image);
            }
        }
        inputs.references.reverse();
        let bytes = self.gemini(spec.body(inputs)).await?;
        let output = spec.finish(bytes).await?;
        ensure!(output.1.len() <= 10_000_000, "output too large for Discord");
        Ok(output)
    }

    pub async fn vision_inputs(&self, message: &Value) -> Vec<Value> {
        let mut inputs = Vec::new();
        for file in message["attachments"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|f| s(f, "content_type").starts_with("image/"))
        {
            let url = s(file, "url");
            // Fakecord's loopback files aren't accessible to hosted models.
            let image = if self.test && !url.starts_with("https://") {
                let Ok(bytes) = self.attachment(url).await else {
                    continue;
                };
                let Ok(part) = image_input(&bytes) else {
                    continue;
                };
                format!("data:{};base64,{}", s(&part, "mime_type"), s(&part, "data"))
            } else if url.starts_with("https://cdn.discordapp.com/")
                || url.starts_with("https://media.discordapp.net/")
            {
                url.to_owned()
            } else {
                continue;
            };
            inputs.push(json!({"type":"input_image","image_url":image,"detail":"auto"}));
        }
        inputs
    }

    async fn attachment(&self, url: &str) -> Result<Vec<u8>> {
        ensure!(
            url.starts_with("https://cdn.discordapp.com/")
                || url.starts_with("https://media.discordapp.net/")
                || (self.test
                    && url.starts_with(&format!("{}/attachments/", required("FAKECORD_URL")?))),
            "invalid attachment"
        );
        limited_bytes(
            self.http
                .get(url)
                .timeout(Duration::from_secs(15))
                .send()
                .await?,
        )
        .await
    }
    async fn gemini(&self, body: Value) -> Result<Vec<u8>> {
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
        let kind = s(&body["response_format"], "type");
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
        let media = output(&result, kind).context("no Gemini output")?;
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
}
pub fn request(kind: MediaKind, prompt: &str) -> Value {
    json!({"name":kind,"options":[{"name":"prompt","value":prompt}]})
}
// Keep whole recent edit steps. Discord counts UTF-16 code units.
pub(crate) fn prompt_chain(previous: &str, prompt: &str) -> String {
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

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn still_quality_and_transparency() {
        let mut req = request(MediaKind::Img, "a cat");
        req["aspect_ratio"] = json!("16:9");
        let body = Spec::new(&req).unwrap().body(Default::default());
        assert_eq!(
            body["response_format"],
            json!({"type":"image","image_size":"1K","mime_type":"image/jpeg","aspect_ratio":"16:9","background":"opaque"})
        );
        assert_eq!(body["generation_config"]["thinking_level"], "minimal");
        req["quality"] = json!(true);
        let body = Spec::new(&req).unwrap().body(Default::default());
        assert_eq!(body["response_format"]["image_size"], "2K");
        assert_eq!(body["generation_config"]["thinking_level"], "high");
        req["transparent"] = json!(true);
        let body = Spec::new(&req).unwrap().body(Default::default());
        assert_eq!(body["response_format"]["mime_type"], "image/png");
        req["name"] = json!("emoji");
        req["transparent"] = Value::Null;
        let body = Spec::new(&req).unwrap().body(Default::default());
        assert_eq!(body["response_format"]["aspect_ratio"], "1:1");
        assert_eq!(body["response_format"]["background"], "transparent");
    }
    #[tokio::test]
    async fn file_format_follows_provider_and_invalid_responses_fail() {
        let req = request(MediaKind::Img, "a cat");
        let spec = Spec::new(&req).unwrap();
        for (format, ext) in [
            (image::ImageFormat::Png, "png"),
            (image::ImageFormat::Jpeg, "jpg"),
        ] {
            let mut buf = Cursor::new(vec![]);
            image::DynamicImage::new_rgb8(10, 10)
                .write_to(&mut buf, format)
                .unwrap();
            assert_eq!(spec.finish(buf.into_inner()).await.unwrap().0, ext)
        }
        assert!(spec.finish(vec![]).await.is_err());
        let request = request(MediaKind::Video, "a cat");
        let video = Spec::new(&request).unwrap();
        let mp4 = b"\x00\x00\x00\x14ftypisom".to_vec();
        assert_eq!(video.finish(mp4.clone()).await.unwrap(), ("mp4", mp4));
        assert!(output(&json!({"status":"failed","error":"quota"}), "image").is_none());
    }
    #[test]
    fn video_routes_and_task_per_image_count() {
        let mut req = request(MediaKind::Video, "x");
        req["aspect_ratio"] = json!("9:16");
        let body = Spec::new(&req).unwrap().body(Default::default());
        assert_eq!(
            body["response_format"],
            json!({"type":"video","aspect_ratio":"9:16"})
        );
        assert!(body.get("generation_config").is_none());
        for (kind, transparent) in [(MediaKind::Gif, false), (MediaKind::GifEmoji, true)] {
            let mut req = request(kind, "x");
            req["options"].as_array_mut().unwrap().extend([
                json!({"name":"frames","value":30}),
                json!({"name":"fps","value":6}),
                json!({"name":"loop_delay","value":3}),
            ]);
            let spec = Spec::new(&req).unwrap();
            assert_eq!(spec.transparent, transparent);
            for (count, task) in [(1, "image_to_video"), (3, "reference_to_video")] {
                let body = spec.body(prompt::Inputs {
                    references: vec![json!("ref"); count],
                    ..Default::default()
                });
                assert_eq!(
                    body["response_format"],
                    json!({"type":"video","aspect_ratio":"16:9","resolution":"360p","duration":"5s"})
                );
                assert_eq!(body["generation_config"]["video_config"]["task"], task);
                assert_eq!(body["input"][count]["type"], "text");
                assert_eq!(body["input"][0], "ref");
            }
            req["transparent"] = json!(!transparent);
            assert_ne!(Spec::new(&req).unwrap().transparent, transparent);
        }
    }
}
