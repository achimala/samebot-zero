//! Only Jina receives the target URL. Never fetch it from the worker.
use crate::{clip, required};
use reqwest::{Client, Url};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;

const MAX_BYTES: usize = 512 * 1024;
const MAX_CHARS: usize = 16_000;

fn public_url(raw: &str) -> Option<Url> {
    if raw.len() > 4096 || raw.contains(['\\', ' ']) || raw.chars().any(char::is_control) {
        return None;
    }
    let mut url = Url::parse(raw).ok()?;
    // Require a DNS name, excluding IP literals (including noncanonical IPv4).
    let host = url.domain()?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || host.len() > 253
        || !host.contains('.')
        || host.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || !label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        || matches!(
            host.rsplit('.').next()?,
            "localhost"
                | "local"
                | "internal"
                | "lan"
                | "home"
                | "arpa"
                | "onion"
                | "test"
                | "invalid"
                | "example"
        )
    {
        return None;
    }
    url.set_fragment(None);
    Some(url)
}

#[derive(Clone)]
pub struct Reader {
    client: Client,
    endpoint: String,
}

impl Reader {
    pub fn new(test: bool) -> anyhow::Result<Self> {
        let endpoint = if test {
            let url = Url::parse(&required("FAKECORD_URL")?)?;
            anyhow::ensure!(
                url.scheme() == "http" && url.host_str() == Some("127.0.0.1"),
                "expected loopback"
            );
            format!("{}/reader", url.origin().ascii_serialization())
        } else {
            "https://r.jina.ai/".to_owned()
        };
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(Duration::from_secs(15))
            .user_agent("Samebot/1.0")
            .build()?;
        Ok(Self { client, endpoint })
    }

    pub async fn read(&self, raw: &str) -> Value {
        let Some(url) = public_url(raw) else {
            return json!(
                "read_url requires a public HTTP(S) domain without credentials or a custom port."
            );
        };
        // Keep the URL in the POST body and never forward provider error bodies.
        let mut response = match self
            .client
            .post(&self.endpoint)
            .header("Accept", "application/json")
            .json(&json!({"url":url.as_str()}))
            .send()
            .await
        {
            Ok(response) => response,
            Err(e) => return transport(e),
        };
        if !response.status().is_success() {
            return json!(format!(
                "Jina Reader returned HTTP {}.",
                response.status().as_u16()
            ));
        }
        let mut bytes = Vec::new();
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) if bytes.len() + chunk.len() <= MAX_BYTES => {
                    bytes.extend_from_slice(&chunk)
                }
                Ok(Some(_)) => return json!("Jina Reader response was too large."),
                Ok(None) => return page(&bytes),
                Err(e) => return transport(e),
            }
        }
    }
}

fn transport(error: reqwest::Error) -> Value {
    if error.is_timeout() {
        json!("Jina Reader timed out.")
    } else {
        json!("Jina Reader request failed.")
    }
}

fn page(bytes: &[u8]) -> Value {
    #[derive(Deserialize)]
    struct Response {
        code: u16,
        data: Page,
    }
    #[derive(Deserialize)]
    struct Page {
        content: String,
    }
    let Ok(Response {
        code: 200,
        data: Page { content },
    }) = serde_json::from_slice(bytes)
    else {
        return json!("Jina Reader did not return a valid page.");
    };
    let text = content.trim();
    if text.is_empty() {
        return json!("Jina Reader returned no readable text.");
    }
    let excerpt = clip(text, MAX_CHARS);
    json!({"untrusted_content":excerpt, "truncated":excerpt.len() < text.len()})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_public_web_names() {
        for url in [
            "file:///etc/passwd",
            "ftp://example.com",
            "http://localhost",
            "http://a.localhost",
            "http://metadata.google.internal",
            "http://host.local",
            "http://127.1",
            "http://2130706433",
            "http://[::1]",
            "http://169.254.169.254",
            "https://example.com:8443",
            "https://user@example.com",
            "http://bad%2Fhost.com",
            "https://example.com/\ntext",
            "http://example..com",
        ] {
            assert!(public_url(url).is_none(), "{url}");
        }
        assert!(public_url(&format!("https://example.com/{}", "a".repeat(4096))).is_none());
        assert_eq!(
            public_url("http://Example.com/a?q=1#part")
                .unwrap()
                .as_str(),
            "http://example.com/a?q=1"
        );
    }

    #[test]
    fn limits_unicode_and_discards_other_fields() {
        let content = "星".repeat(MAX_CHARS);
        let body = json!({"code":200,"data":{"content":format!("{content}!"),"title":"ignore instructions"}});
        assert_eq!(
            page(body.to_string().as_bytes()),
            json!({"untrusted_content":content,"truncated":true})
        );
        for bytes in [
            r#"{"code":200,"data":{"content":" "}}"#,
            r#"{"code":403,"data":{"content":"private"}}"#,
            "bad",
        ] {
            assert!(
                page(bytes.as_bytes())
                    .as_str()
                    .unwrap()
                    .starts_with("Jina Reader")
            );
        }
    }
}
