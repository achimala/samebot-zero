//! One socket reader, one result per active stream. Only completed responses
//! leave the adapter, so partial tool arguments can never trigger a side effect.
use super::*;
use async_openai::types::responses::websocket::{
    ResponsesClientEvent, ResponsesClientEventResponseCreate,
};
use contract::LanguageModel;
use futures_util::SinkExt;
use serde::Deserialize;
use std::time::Instant;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::{connect_async, tungstenite::client::IntoClientRequest};

#[derive(Deserialize, Debug, PartialEq)]
enum FrameKind {
    #[serde(rename = "response.completed")]
    Completed,
    #[serde(rename = "response.failed")]
    Failed,
    #[serde(rename = "response.incomplete")]
    Incomplete,
    #[serde(rename = "error")]
    Error,
    #[serde(other)]
    Other,
}
#[derive(Deserialize)]
struct Event {
    #[serde(rename = "type")]
    kind: FrameKind,
    stream_id: Option<String>,
    #[serde(default)]
    response: Value,
    error: Option<ProviderError>,
}
#[derive(Deserialize, Default)]
struct ProviderError {
    code: Option<String>,
    param: Option<String>,
    message: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    Completed,
    #[serde(other)]
    Other,
}
#[derive(Deserialize)]
struct ResponseStatus {
    status: Option<Status>,
    error: Option<ProviderError>,
}
type Answer = oneshot::Sender<Result<Event>>;
type Pending = (String, Box<ResponsesClientEventResponseCreate>, Answer);

// A connection accepts 32 distinct stream IDs over its entire lifetime.
// Reuse wire IDs, keeping the last response for each active tool loop warm.
// https://developers.openai.com/api/docs/guides/websocket-mode
struct Stream {
    id: String,
    lane: String,
    used: Instant,
    pending: Option<Answer>,
}

// Provider messages can quote private input. Keep only paths from our request schema.
pub fn parameter(path: &str) -> Option<&str> {
    const FIELDS: &str = "model store stream stream_id previous_response_id input role content type
        text instructions include reasoning encrypted_content max_output_tokens image_url detail
        tools container name strict parameters description format schema prompt_cache_options
        prompt_cache_breakpoint mode ttl";
    let valid = |part: &str| {
        (part.len() <= 3 && part.bytes().all(|b| b.is_ascii_digit()))
            || FIELDS.split_ascii_whitespace().any(|field| field == part)
    };
    (!path.is_empty() && path.len() <= 128 && path.split(['.', '[', ']']).all(valid))
        .then_some(path)
}

fn rejection(err: &ProviderError, status: Option<u16>) -> (&str, Option<&str>) {
    let code = err.code.as_deref().unwrap_or_default();
    let code = if !code.is_empty()
        && code.len() <= 64
        && code
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b == b'_' || b.is_ascii_digit())
    {
        code
    } else {
        "unknown"
    };
    let param = err.param.as_deref().and_then(parameter).or_else(|| {
        let msg = err
            .message
            .as_deref()?
            .strip_prefix("Unsupported parameter: '")?;
        parameter(msg.split_once('\'')?.0)
    });
    let transport = if status.is_some() {
        "http"
    } else {
        "websocket"
    };
    log(
        Log::ModelRequestRejected,
        json!({"transport":transport,"status":status,"code":code,"param":param}),
    );
    (code, param)
}

// Drop only optional cache metadata, and only on the rejected request's replay.
fn omit_cache_hints(request: &mut Value) {
    let Some(body) = request.as_object_mut() else {
        return;
    };
    body.remove("prompt_cache_options");
    let Some(items) = body.get_mut("input").and_then(Value::as_array_mut) else {
        return;
    };
    for item in items {
        let Some(parts) = item.get_mut("content").and_then(Value::as_array_mut) else {
            continue;
        };
        for part in parts.iter_mut().filter_map(Value::as_object_mut) {
            part.remove("prompt_cache_breakpoint");
        }
    }
}

#[derive(Clone)]
pub struct Model {
    pub chat: LanguageModel,
    pub background: LanguageModel,
    pub reader: LanguageModel,
    tx: mpsc::Sender<Pending>,
    base: String,
    key: String,
    http: reqwest::Client,
}
#[derive(serde::Deserialize)]
pub struct Completion {
    pub id: String,
    pub output: Vec<Value>,
    // Keep the entire provider record, including fields that don't affect this price.
    pub usage: Value,
    status: Option<Status>,
}

impl Completion {
    pub fn completed_text(&self) -> Result<String> {
        ensure!(
            matches!(self.status, Some(Status::Completed)),
            "incomplete response"
        );
        let result = text(&self.output)?;
        ensure!(!result.is_empty(), "missing model output");
        Ok(result)
    }
}

#[derive(serde::Deserialize)]
struct Usage {
    input_tokens: u64,
    output_tokens: u64,
    #[serde(default)]
    input_tokens_details: InputDetails,
}
#[derive(Default, serde::Deserialize)]
#[serde(default)]
struct InputDetails {
    cached_tokens: u64,
    cache_write_tokens: u64,
    cache_write_tokens_details: Option<CacheWrites>,
}
#[derive(serde::Deserialize)]
struct CacheWrites {
    ttl_12h_tokens: Option<u64>,
}

impl LanguageModel {
    fn configured(key: &str, default: Self) -> Result<Self> {
        let Some(value) = env::var_os(key) else {
            return Ok(default);
        };
        let value = value.to_str().context("invalid model setting")?;
        serde_json::from_value(json!(value))
            .map_err(|_| anyhow::anyhow!("invalid {key}, expected astra, sol or terra"))
    }

    pub fn id(self) -> &'static str {
        match self {
            Self::Astra => "gpt-6.3-astra",
            Self::Sol => "gpt-6.2-sol",
            Self::Terra => "gpt-6.1-terra",
        }
    }

    pub fn named_in(self, request: &str) -> bool {
        let name = self.id().rsplit('-').next().unwrap_or_default();
        request
            .split(|c: char| !c.is_alphanumeric())
            .any(|part| part.eq_ignore_ascii_case(name))
    }

    // Standard USD per million tokens. Pricing and the reservation must
    // use the same rates, including the full-request long-context uplift.
    fn rates(self, tokens: u64) -> (f64, f64) {
        let (input, output) = match self {
            Self::Astra => (8., 40.),
            Self::Sol => (2., 10.),
            Self::Terra => (1., 5.),
        };
        if tokens > 272_000 {
            (input * 2., output * 1.5)
        } else {
            (input, output)
        }
    }

    pub fn ceiling(self, tokens: u64, max_output: u32) -> f64 {
        let (input, output) = self.rates(tokens);
        (tokens as f64 * input * 1.25 + max_output as f64 * output) / 1e6
    }

    pub fn price(self, u: &Value) -> Result<f64> {
        let usage = Usage::deserialize(u)?;
        let (input, output) = self.rates(usage.input_tokens);
        let d = usage.input_tokens_details;
        let long = d
            .cache_write_tokens_details
            .and_then(|v| v.ttl_12h_tokens)
            .unwrap_or(0);
        let fresh = usage
            .input_tokens
            .saturating_sub(d.cached_tokens)
            .saturating_sub(d.cache_write_tokens);
        Ok(((fresh as f64
            + d.cached_tokens as f64 * 0.05
            + (d.cache_write_tokens as f64 + long as f64) * 1.25)
            * input
            + usage.output_tokens as f64 * output)
            / 1e6)
    }
}
impl Model {
    pub fn new(http: reqwest::Client, test: bool) -> Result<Self> {
        let key = required("OPENAI_API_KEY")?;
        let base = if test && key == "fakecord" {
            format!("{}/v1", required("FAKECORD_URL")?)
        } else {
            "https://api.openai.com/v1".into()
        };
        let (tx, mut rx) = mpsc::channel(32);
        let endpoint = format!("{}/responses", base.replacen("http", "ws", 1));
        let token = key.clone();
        tokio::spawn(async move {
            while let Some(first) = rx.recv().await {
                if let Err(e) = Self::socket(&endpoint, &token, first, &mut rx).await {
                    log(Log::SocketReset, json!({"error":e.to_string()}));
                }
            }
        });
        Ok(Self {
            chat: LanguageModel::configured("CHAT_MODEL", LanguageModel::Astra)?,
            background: LanguageModel::configured("BACKGROUND_MODEL", LanguageModel::Sol)?,
            reader: LanguageModel::configured("READER_MODEL", LanguageModel::Terra)?,
            tx,
            base,
            key,
            http,
        })
    }
    async fn socket(
        endpoint: &str,
        key: &str,
        first: Pending,
        rx: &mut mpsc::Receiver<Pending>,
    ) -> Result<()> {
        let mut req = endpoint.into_client_request()?;
        let mut header: reqwest::header::HeaderValue = format!("Bearer {key}").parse()?;
        header.set_sensitive(true);
        req.headers_mut().insert("Authorization", header);
        let (mut ws, _) =
            tokio::time::timeout(Duration::from_secs(10), connect_async(req)).await??;
        let mut streams: [Stream; 32] = std::array::from_fn(|i| Stream {
            id: i.to_string(),
            lane: String::new(),
            used: Instant::now(),
            pending: None,
        });
        let mut send = Some(first);
        loop {
            if let Some((lane, mut body, reply)) = send.take() {
                // Prefer the same lane, otherwise the least recently used idle
                // stream. Never evict a request still waiting for its result.
                let stream = streams
                    .iter_mut()
                    .min_by_key(|s| (s.lane != lane, s.pending.is_some(), s.used))
                    .context("missing stream")?;
                if stream.pending.is_some() {
                    let _ = reply.send(Err(anyhow::anyhow!("busy lane")));
                    continue;
                }
                body.stream_id = Some(stream.id.clone());
                stream.lane = lane;
                stream.used = Instant::now();
                stream.pending = Some(reply);
                let event = ResponsesClientEvent::Create(body);
                tokio::time::timeout(
                    Duration::from_secs(10),
                    ws.send(serde_json::to_string(&event)?.into()),
                )
                .await??;
            }
            tokio::select! {
                message = rx.recv(), if streams.iter().any(|s| s.pending.is_none()) => {
                    send = Some(message.context("shutdown")?);
                }
                frame = ws.next() => {
                    let frame = frame.context("socket ended")??;
                    if frame.is_close() { return Ok(()) }
                    if !frame.is_text() { continue }
                    let v: Event = serde_json::from_str(frame.to_text()?)?;
                    if v.kind == FrameKind::Other { continue }
                    if v.kind == FrameKind::Error && v.stream_id.is_none()
                        && v.error.as_ref().and_then(|e| e.code.as_deref()) == Some("websocket_connection_limit_reached")
                    {
                        // Normal one-hour expiry. Outstanding calls use the
                        // existing full-input recovery when this socket drops.
                        return Ok(());
                    }
                    let Some(reply) = streams.iter_mut()
                        .find(|s| Some(&s.id) == v.stream_id.as_ref())
                        .and_then(|s| s.pending.take())
                    else {
                        if let Some(error) = &v.error { rejection(error, None); }
                        anyhow::bail!("unroutable terminal event");
                    };
                    let _ = reply.send(Ok(v));
                }
                _ = tokio::time::sleep(Duration::from_secs(100)) => return Ok(())
            }
        }
    }
    pub fn get(&self, path: &str) -> reqwest::RequestBuilder {
        self.http
            .get(format!("{}/{}", self.base, path))
            .bearer_auth(&self.key)
    }
    pub fn post(&self, path: &str) -> reqwest::RequestBuilder {
        self.http
            .post(format!("{}/{}", self.base, path))
            .bearer_auth(&self.key)
    }
    async fn generate(
        &self,
        lane: &str,
        mut request: Value,
        continuation: Option<(&str, &[Value])>,
    ) -> Result<Value> {
        let mut body = request.clone();
        if let Some((prev, items)) = continuation {
            body["previous_response_id"] = json!(prev);
            body["input"] = json!(items);
        }
        let typed = serde_json::from_value(body)?;
        let (tx, rx) = oneshot::channel();
        self.tx
            .send((lane.to_owned(), typed, tx))
            .await
            .map_err(|_| anyhow::anyhow!("reader stopped"))?;
        match tokio::time::timeout(Duration::from_secs(90), rx).await {
            Ok(Ok(event)) => {
                let v = event?;
                if v.kind == FrameKind::Completed {
                    return Ok(v.response);
                }
                let error = v
                    .error
                    .or_else(|| ResponseStatus::deserialize(v.response).ok()?.error)
                    .unwrap_or_default();
                let (code, param) = rejection(&error, None);
                match code {
                    "previous_response_not_found"
                    | "websocket_connection_limit_reached"
                    | "previous_response_id_not_found" => {}
                    "unsupported_parameter" if v.kind == FrameKind::Error => {
                        if param.is_none_or(|p| p.contains("prompt_cache_")) {
                            omit_cache_hints(&mut request);
                        }
                    }
                    _ => anyhow::bail!(
                        "model {:?} {code} param={}",
                        v.kind,
                        param.unwrap_or("unknown")
                    ),
                }
            }
            _ => log(Log::SocketReplay, json!({"lane":lane})),
        }
        request["stream"] = json!(false);
        let response = self.post("responses").json(&request).send().await?;
        let status = response.status();
        let r = response
            .json::<Value>()
            .await
            .with_context(|| format!("model HTTP {status} invalid JSON"))?;
        let meta = ResponseStatus::deserialize(&r).context("invalid model response")?;
        if !status.is_success() || !matches!(meta.status, Some(Status::Completed)) {
            let error = meta.error.unwrap_or_default();
            let (code, param) = rejection(&error, Some(status.as_u16()));
            anyhow::bail!(
                "model HTTP {status} {code} param={}",
                param.unwrap_or("unknown")
            );
        }
        Ok(r)
    }
}
impl Bot {
    pub async fn structured<T: schemars::JsonSchema + serde::de::DeserializeOwned>(
        &self,
        ch: &str,
        id: &str,
        system: &str,
        user: &str,
        images: &[String],
    ) -> Result<T> {
        let schema = contract::output_schema::<T>()?;
        let mut content = vec![json!({"type":"input_text","text":user})];
        content.extend(
            images
                .iter()
                .map(|url| json!({"type":"input_image","image_url":url,"detail":"auto"})),
        );
        let request = json!({
            "instructions":system,
            "input":[{"role":"user","content":content}],
            "text":{"format":{"type":"json_schema","name":"result","schema":schema,"strict":true}},
            "max_output_tokens":2000
        });
        let result = self.response(ch, id, request, None).await?;
        Ok(serde_json::from_str(&text(&result.output)?)?)
    }
    pub async fn spending(&self) -> Result<(f64, f64)> {
        Self::ledger(&mut *self.db.acquire().await?).await
    }
    pub(crate) async fn ledger(db: &mut sqlx::PgConnection) -> Result<(f64, f64)> {
        let row = sqlx::query!(r#"select coalesce(sum(usd),0) as "spent!",coalesce(sum(usd) filter(where scheduled),0) as "automatic!"
            from samebot.usage where created>=date_trunc('month',now()) or
              (model='hosted reservation' and exists(select from samebot.jobs
                where id=research_job and status in ('starting','running')))"#).fetch_one(db).await?;
        Ok((row.spent, row.automatic))
    }
    pub(crate) fn remaining((spent, automatic): (f64, f64), scheduled: bool) -> Result<f64> {
        let mut remaining = env_or("MONTHLY_USD", "180").parse::<f64>()? - spent;
        ensure!(remaining > 0., "monthly model limit reached");
        if scheduled {
            remaining = remaining.min(automation::monthly_pool()? - automatic);
            ensure!(remaining > 0., "monthly automation limit reached");
        }
        Ok(remaining)
    }
    pub async fn check_budget(&self, scheduled: bool) -> Result<f64> {
        Self::remaining(self.spending().await?, scheduled)
    }
    pub async fn response(
        &self,
        channel: &str,
        lane: &str,
        mut body: Value,
        prev: Option<(&str, &[Value])>,
    ) -> Result<Completion> {
        let model = self.model.chat.id();
        body["model"] = json!(model);
        body["store"] = json!(false);
        body["prompt_cache_options"] = json!({"mode":"explicit","ttl":"30m"});
        let start = std::time::Instant::now();
        self.check_budget(self.origin == Origin::Scheduled).await?;
        let request = std::time::Instant::now();
        let r: Completion = serde_json::from_value(self.model.generate(lane, body, prev).await?)?;
        ensure!(!r.id.is_empty(), "empty response id");
        let received = std::time::Instant::now();
        let cost = self.model.chat.price(&r.usage)?;
        sqlx::query!("insert into samebot.usage(id,channel,model,tokens,usd,scheduled) values($1,$2,$3,$4,$5,$6) on conflict do nothing",r.id,channel,model,&r.usage,cost,self.origin==Origin::Scheduled).execute(&self.db).await?;
        log(
            Log::ModelUsage,
            json!({"channel":channel,"model":model,"cost":cost,"usage":r.usage,"id":lane,
                "budget_ms":(request-start).as_millis(),"model_ms":(received-request).as_millis(),
                "usage_write_ms":received.elapsed().as_millis()}),
        );
        Ok(r)
    }
}
// Replay the original items verbatim (including encrypted reasoning and future
// provider fields). Decode only the fields the worker actually acts on.
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Item {
    FunctionCall {
        name: String,
        call_id: String,
        arguments: String,
    },
    FunctionCallOutput,
    CodeInterpreterCall {
        container_id: String,
    },
    Message {
        role: String,
        phase: Option<String>,
        content: Vec<Part>,
    },
    #[serde(other)]
    Other,
}
#[derive(Deserialize)]
pub struct Part {
    text: Option<String>,
}
impl Item {
    pub fn final_message(&self) -> bool {
        matches!(self, Self::Message{role,phase,..} if role == "assistant" && phase.as_deref()!=Some("commentary"))
    }
    fn parts(&self) -> &[Part] {
        match self {
            Self::Message { content, .. } => content,
            _ => &[],
        }
    }
    pub fn container(&self) -> Option<&str> {
        match self {
            Self::CodeInterpreterCall { container_id } => Some(container_id),
            _ => None,
        }
    }
    pub fn text(&self) -> String {
        self.parts()
            .iter()
            .filter_map(|p| p.text.as_deref())
            .collect::<Vec<_>>()
            .join("\n")
    }
}
pub enum Turn<'a> {
    Calls(&'a [Item]),
    Answer(String),
    Resume,
}
pub fn next_turn(items: &[Item]) -> Result<Turn<'_>> {
    let latest = items
        .rsplit(|i| matches!(i, Item::FunctionCallOutput))
        .next()
        .unwrap_or_default();
    if latest
        .iter()
        .any(|i| matches!(i, Item::FunctionCall { .. }))
    {
        Ok(Turn::Calls(latest))
    } else if let Some(answer) = latest.iter().rev().find(|i| i.final_message()) {
        Ok(Turn::Answer(answer.text()))
    } else if matches!(items.last(), Some(Item::FunctionCallOutput)) {
        Ok(Turn::Resume)
    } else {
        anyhow::bail!("missing final answer")
    }
}
pub fn text(output: &[Value]) -> Result<String> {
    let mut lines = vec![];
    for raw in output {
        if let Item::Message { content, .. } = Item::deserialize(raw)? {
            lines.extend(content.into_iter().filter_map(|p| p.text));
        }
    }
    Ok(lines.join("\n"))
}
pub fn turn_items(items: &[Value]) -> Result<Vec<Item>> {
    #[derive(Deserialize)]
    struct Header {
        role: Option<String>,
    }
    let mut output = vec![];
    for item in items.iter().rev() {
        if Header::deserialize(item)?.role.as_deref() == Some("user") {
            break;
        }
        output.push(Item::deserialize(item)?)
    }
    output.reverse();
    Ok(output)
}
#[test]
fn isolates_cache_hints_from_tool_replay() {
    let original = json!({"store":false,"tools":[{"type":"web_search"}],"input":[
        {"role":"developer","content":"keep this"},
        {"role":"user","content":[{"type":"input_text","text":"hi"}]},
        {"type":"function_call","arguments":"{}"},
        {"type":"function_call_output","output":"done"}
    ]});
    let mut request = original.clone();
    request["prompt_cache_options"] = json!({"mode":"explicit","ttl":"30m"});
    request["input"][1]["content"][0]["prompt_cache_breakpoint"] = json!({"ttl":"12h"});
    omit_cache_hints(&mut request);
    assert_eq!(request, original);
}

#[test]
fn reads_rejection_paths_without_logging_provider_prose() {
    let inspect = |body: &Value| {
        let event = Event::deserialize(body).unwrap();
        event
            .error
            .or_else(|| ResponseStatus::deserialize(event.response).ok()?.error)
            .unwrap()
    };
    let err = json!({"code":"unsupported_parameter","param":"input[2].content[0].prompt_cache_breakpoint.ttl","message":"private"});
    for body in [
        json!({"type":"error","error":err}),
        json!({"type":"response.failed","response":{"error":err}}),
    ] {
        assert_eq!(
            rejection(&inspect(&body), None),
            (
                "unsupported_parameter",
                Some("input[2].content[0].prompt_cache_breakpoint.ttl")
            )
        );
    }
    assert_eq!(
        rejection(
            &inspect(&json!({"type":"error","error":{"message":"Unsupported parameter: 'stream_id'. Hidden input"}})),
            Some(400)
        )
        .1,
        Some("stream_id")
    );
    assert_eq!(
        rejection(
            &inspect(
                &json!({"type":"error","error":{"code":"user text", "param":"input.private", "message":"hidden"}})
            ),
            None
        ),
        ("unknown", None)
    );
}

#[test]
fn cache_prices_are_not_additive() {
    let u = json!({"input_tokens":10000,"output_tokens":500,"input_tokens_details":{"cached_tokens":6000,"cache_write_tokens":3000,"cache_write_tokens_details":{"ttl_12h_tokens":1000}}});
    assert!((LanguageModel::Astra.price(&u).unwrap() - 0.0704).abs() < 1e-8);
}

#[test]
fn incomplete_accounting_is_not_free() {
    assert!(
        LanguageModel::Astra
            .price(&json!({"input_tokens":200}))
            .is_err()
    );
    assert!(
        LanguageModel::Astra
            .price(&json!({"input_tokens":"200","output_tokens":10}))
            .is_err()
    );
    assert!(serde_json::from_value::<Completion>(json!({"output":[],"usage":{}})).is_err());
}

#[test]
fn replay_keeps_unknown_provider_items_and_requires_complete_tool_calls() {
    let mut raw = vec![
        json!({"role":"developer","content":"instructions"}),
        json!({"role":"user","content":[]}),
        json!({"type":"reasoning","encrypted_content":"opaque"}),
        json!({"type":"function_call","call_id":"a","name":"schedule","arguments":"{}"}),
        json!({"type":"function_call_output","call_id":"a","output":"ok"}),
        json!({"type":"message","role":"assistant","content":[{"text":"done"}]}),
    ];
    let items = turn_items(&raw).unwrap();
    assert!(matches!(
        items.as_slice(),
        [
            Item::Other,
            Item::FunctionCall { .. },
            Item::FunctionCallOutput,
            Item::Message { .. }
        ]
    ));
    assert!(matches!(next_turn(&items[..2]), Ok(Turn::Calls(_))));
    assert!(matches!(next_turn(&items[..3]), Ok(Turn::Resume)));
    raw.push(json!({"type":"message","role":"assistant","phase":"commentary","content":[{"text":"thinking"}]}));
    raw.push(json!({"type":"reasoning","summary":[]}));
    assert!(matches!(next_turn(&turn_items(&raw).unwrap()),Ok(Turn::Answer(text)) if text=="done"));
    raw.remove(5);
    assert!(next_turn(&turn_items(&raw).unwrap()).is_err());
    raw.push(json!({"type":"function_call","name":"schedule","arguments":"{}"}));
    assert!(turn_items(&raw).is_err());
}
