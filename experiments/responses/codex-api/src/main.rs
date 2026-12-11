use codex_api::*;
use codex_http_client::{HttpClientFactory, OutboundProxyPolicy};
use futures_util::StreamExt;
use http::HeaderMap;
use std::{sync::Arc, time::Duration};
struct Key;
impl AuthProvider for Key {
    fn add_auth_headers(&self, h: &mut HeaderMap) -> Result<(), AuthError> {
        let mut k: http::HeaderValue =
            format!("Bearer {}", std::env::var("OPENAI_API_KEY").unwrap())
                .parse()
                .unwrap();
        k.set_sensitive(true);
        h.insert("Authorization", k);
        Ok(())
    }
}
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    codex_utils_rustls_provider::ensure_rustls_crypto_provider();
    let client = ResponsesWebsocketClient::new(
        Provider {
            name: "OpenAI".into(),
            base_url: "https://api.openai.com/v1".into(),
            query_params: None,
            headers: HeaderMap::new(),
            retry: RetryConfig {
                max_attempts: 1,
                base_delay: Duration::from_millis(1),
                retry_429: false,
                retry_5xx: false,
                retry_transport: false,
            },
            stream_idle_timeout: Duration::from_secs(25),
        },
        Arc::new(Key),
    );
    let factory = HttpClientFactory::new(OutboundProxyPolicy::ReqwestDefault);
    let ws = client
        .connect(&factory, HeaderMap::new(), HeaderMap::new(), None, None)
        .await?;
    let mut prev = None;
    for prompt in ["Reply with only PLUM", "Repeat the last reply exactly"] {
        let req = ResponsesApiRequest {
            model: "gpt-6.3-astra".into(),
            stream: true,
            service_tier: None,
            input: serde_json::from_value(
                serde_json::json!([{"type":"message","role":"user","content":[{"type":"input_text","text":prompt}]}]),
            )?,
            tools: None,
            tool_choice: "auto".into(),
            parallel_tool_calls: true,
            reasoning: None,
            store: false,
            stream_options: None,
            include: vec![],
            prompt_cache_key: None,
            prompt_cache_options: None,
            text: None,
            client_metadata: None,
            access_programs: None,
            request_country: Default::default(),
        };
        let mut create = ResponseCreateWsRequest::from(&req);
        create.previous_response_id = prev.take();
        let mut events = ws
            .stream_request(
                ResponsesWsRequest::ResponseCreate(create),
                prompt.starts_with("Repeat"),
                None,
            )
            .await?;
        let mut text = String::new();
        while let Some(evt) = events.next().await {
            match evt? {
                ResponseEvent::Completed { response_id, .. } => {
                    prev = Some(response_id);
                    break;
                }
                ResponseEvent::OutputTextDelta(delta) => text.push_str(&delta),
                _ => {}
            }
        }
        anyhow::ensure!(
            prev.is_some() && text.trim() == "PLUM",
            "unexpected response {text}"
        );
        println!("completed {prompt}");
    }
    Ok(())
}
