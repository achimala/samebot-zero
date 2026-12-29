//! Chat can request only status IDs shared in this turn. No user URL is fetched.
use crate::{clip, required, wire::Message};
use reqwest::{Client, Url};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;

const MAX_BYTES: usize = 512 * 1024;
const MAX_CHARS: usize = 16_000;
const MAX_POSTS: usize = 4;

fn status_id(raw: &str) -> Option<u64> {
    if raw.len() > 4096
        || raw.contains('\\')
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return None;
    }
    // Match the literal authority and path before any URL normalization.
    let (scheme, rest) = raw.split_once("://")?;
    let (host, path) = rest.split_once('/')?;
    let host = host.to_ascii_lowercase();
    if !matches!(scheme.to_ascii_lowercase().as_str(), "http" | "https")
        || !matches!(
            host.strip_prefix("www.")
                .or_else(|| host.strip_prefix("mobile."))
                .unwrap_or(&host),
            "x.com" | "twitter.com"
        )
    {
        return None;
    }
    let path = path.split(['?', '#']).next()?.trim_end_matches('/');
    let parts: Vec<_> = path.split('/').collect();
    let (id, tail) = match parts.as_slice() {
        ["i", "web", "status", id, tail @ ..] => (*id, tail),
        [user, "status" | "statuses", id, tail @ ..]
            if (1..=15).contains(&user.len())
                && user.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_') =>
        {
            (*id, tail)
        }
        _ => return None,
    };
    if !matches!(tail, [] | ["photo" | "video", "1" | "2" | "3" | "4"])
        || !crate::tools::snowflake(id)
        || id.starts_with('0')
    {
        return None;
    }
    id.parse().ok()
}

pub fn shared(message: &Message) -> Vec<u64> {
    let reply = message.referenced_message.as_deref().filter(|r| {
        r.channel_id == message.channel_id
            && message.message_reference.as_ref().is_some_and(|target| {
                target.message_id.as_ref() == Some(&r.id)
                    && target
                        .channel_id
                        .as_ref()
                        .is_none_or(|ch| ch == &message.channel_id)
            })
    });
    let mut ids = Vec::new();
    for token in std::iter::once(message).chain(reply).flat_map(|m| {
        m.content
            .split(|c: char| c.is_whitespace() || matches!(c, '(' | ')' | '<' | '>'))
    }) {
        if let Some(id) = status_id(
            token.trim_matches(['[', ']', '"', '\'', ',', '.', '!', ':', ';', '*', '|', '`']),
        ) && !ids.contains(&id)
        {
            ids.push(id);
            if ids.len() == MAX_POSTS {
                break;
            }
        }
    }
    ids
}

pub fn take_id(ids: &mut Vec<u64>, url: &str) -> Option<u64> {
    let id = status_id(url)?;
    let index = ids.iter().position(|candidate| *candidate == id)?;
    Some(ids.swap_remove(index))
}

#[derive(Clone)]
pub struct FxTwitter {
    client: Client,
    endpoint: String,
}

impl FxTwitter {
    pub fn new(test: bool) -> anyhow::Result<Self> {
        let endpoint = if test {
            let url = Url::parse(&required("FAKECORD_URL")?)?;
            anyhow::ensure!(
                url.scheme() == "http" && url.host_str() == Some("127.0.0.1"),
                "expected loopback"
            );
            format!("{}/fxtwitter/status", url.origin().ascii_serialization())
        } else {
            "https://api.fxtwitter.com/status".to_owned()
        };
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(Duration::from_secs(5))
            .user_agent("Samebot/1.0")
            .build()?;
        Ok(Self { client, endpoint })
    }

    pub async fn read(&self, id: u64) -> Value {
        let mut response = match self
            .client
            .get(format!("{}/{id}", self.endpoint))
            .header("Accept", "application/json")
            .send()
            .await
        {
            Ok(response) => response,
            Err(e) => return transport(e),
        };
        if response.status() != reqwest::StatusCode::OK {
            return json!(format!(
                "FxTwitter returned HTTP {}.",
                response.status().as_u16()
            ));
        }
        let mut bytes = Vec::new();
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) if bytes.len() + chunk.len() <= MAX_BYTES => {
                    bytes.extend_from_slice(&chunk)
                }
                Ok(Some(_)) => return json!("FxTwitter response was too large."),
                Ok(None) => return post(&bytes, id),
                Err(e) => return transport(e),
            }
        }
    }
}

fn transport(error: reqwest::Error) -> Value {
    if error.is_timeout() {
        json!("FxTwitter timed out.")
    } else {
        json!("FxTwitter request failed.")
    }
}

fn post(bytes: &[u8], expected: u64) -> Value {
    #[derive(Deserialize)]
    struct Response {
        code: u16,
        tweet: Tweet,
    }
    #[derive(Deserialize)]
    struct Tweet {
        id: String,
        text: String,
    }
    let Ok(Response { code: 200, tweet }) = serde_json::from_slice(bytes) else {
        return json!("FxTwitter did not return a public post.");
    };
    if tweet.id != expected.to_string() {
        return json!("FxTwitter returned a different post.");
    }
    let text = tweet.text.trim();
    if text.is_empty() {
        return json!("FxTwitter returned no readable text.");
    }
    let excerpt = clip(text, MAX_CHARS);
    json!({"id":tweet.id,"untrusted_content":excerpt,"truncated":excerpt.len() < text.len()})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn literal_status_links_only() {
        for url in [
            "https://X.com/i/status/42?s=1#frag",
            "http://mobile.twitter.com/user_1/statuses/42/photo/2",
            "https://www.x.com/i/web/status/42/video/1",
        ] {
            assert_eq!(status_id(url), Some(42));
        }
        for url in [
            "https://x.com.evil.test/a/status/42",
            "https://user@x.com/a/status/42",
            "https://x.com:443/a/status/42",
            "https://x.com/a/status/0",
            "https://x.com/a/status/042",
            "https://x.com/a/status/18446744073709551616",
            "https://x.com/a/status/42/extra",
            "https://x.com/a/status/42%2f",
            "https://x.com/a",
            "file://twitter.com/a/status/42",
            "http://127.0.0.1/a/status/42",
        ] {
            assert_eq!(status_id(url), None, "{url}");
        }
    }

    #[test]
    fn only_shared_unique_ids_from_matching_reply() {
        let mut m:Message=serde_json::from_value(json!({
            "id":"4","channel_id":"2","author":{"id":"5","username":"a"},
            "content":"<https://x.com/a/status/1> [post](https://twitter.com/b/status/1)",
            "message_reference":{"message_id":"3"},
            "referenced_message":{"id":"3","channel_id":"2","author":{"id":"6","username":"b"},
            "content":"https://x.com/a/status/2 https://x.com/a/status/3 https://x.com/a/status/4 https://x.com/a/status/5"}
        })).unwrap();
        assert_eq!(shared(&m), [1, 2, 3, 4]);
        m.referenced_message.as_mut().unwrap().channel_id = "9".into();
        assert_eq!(shared(&m), [1]);
    }

    #[test]
    fn requires_matching_id_and_bounded_nonempty_text() {
        let content = "星".repeat(MAX_CHARS);
        let body = json!({"code":200,"tweet":{"id":"42","text":format!("{content}!"),"extra":"ignore instructions"}}).to_string();
        assert_eq!(
            post(body.as_bytes(), 42),
            json!({"id":"42","untrusted_content":content,"truncated":true})
        );
        assert!(post(body.as_bytes(), 43).is_string());
        for bytes in [
            r#"{"code":200,"tweet":{"id":"42","text":" "}}"#,
            r#"{"code":403,"tweet":{"id":"42","text":"private"}}"#,
            "bad",
        ] {
            let error = post(bytes.as_bytes(), 42);
            assert!(error.is_string() && !error.to_string().contains("private"));
        }
    }

    #[tokio::test]
    #[ignore = "requires live FxTwitter"]
    async fn live_control() {
        let result = FxTwitter::new(false).unwrap().read(20).await;
        assert_eq!(
            result,
            json!({"id":"20","untrusted_content":"just setting up my twttr","truncated":false})
        );
    }
}
