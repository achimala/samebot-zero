//! One socket reader, one result per active stream. Only completed responses
//! leave the adapter, so partial tool arguments can never trigger a side effect.
use super::*;
use async_openai::types::responses::websocket::ResponsesClientEvent;
use futures_util::SinkExt;
use std::collections::HashMap;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::{connect_async, tungstenite::client::IntoClientRequest};

type Answer = oneshot::Sender<Result<Value>>;
#[derive(Clone)]
pub struct Model {
    tx: mpsc::Sender<(Value, Answer)>,
    base: String,
    key: String,
    http: reqwest::Client,
}
fn dollars(u: &Value) -> f64 {
    let d = &u["input_tokens_details"];
    let n = |v: &Value| v.as_f64().unwrap_or_default();
    let hit = n(&d["cached_tokens"]);
    let write = n(&d["cache_write_tokens"]);
    let long = n(&d["cache_write_tokens_details"]["ttl_12h_tokens"]);
    let input = n(&u["input_tokens"]);
    let output = n(&u["output_tokens"]);
    ((input - hit - write).max(0.) * 8. + hit * 0.4 + write * 10. + long * 10. + output * 40.) / 1e6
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
                    log(40, "socket reset", json!({"error":e.to_string()}));
                }
            }
        });
        Ok(Self {
            tx,
            base,
            key,
            http,
        })
    }
    async fn socket(
        endpoint: &str,
        key: &str,
        first: (Value, Answer),
        rx: &mut mpsc::Receiver<(Value, Answer)>,
    ) -> Result<()> {
        let mut req = endpoint.into_client_request()?;
        let mut header: reqwest::header::HeaderValue = format!("Bearer {key}").parse()?;
        header.set_sensitive(true);
        req.headers_mut().insert("Authorization", header);
        let (mut ws, _) =
            tokio::time::timeout(Duration::from_secs(10), connect_async(req)).await??;
        let mut pending = HashMap::<String, Answer>::new();
        let mut send = Some(first);
        loop {
            if let Some((body, reply)) = send.take() {
                let lane = s(&body, "stream_id").to_owned();
                if pending.contains_key(&lane) {
                    let _ = reply.send(Err(anyhow::anyhow!("busy lane")));
                    continue;
                }
                pending.insert(lane, reply);
                tokio::time::timeout(Duration::from_secs(10), ws.send(body.to_string().into()))
                    .await??;
            }
            tokio::select! {
                message=rx.recv()=>send=Some(message.context("shutdown")?),
                frame=ws.next()=>{
                    let frame=frame.context("socket ended")??;
                    if frame.is_close(){return Ok(())}
                    if !frame.is_text(){continue}
                    let v:Value=serde_json::from_str(frame.to_text()?)?;
                    match s(&v,"type"){
                        "response.completed"|"response.failed"|"response.incomplete"|"error"=>{
                            let reply=pending.remove(s(&v,"stream_id")).context("unroutable terminal event")?;
                            let _=reply.send(Ok(v));
                        }
                        _=>{}
                    }
                }
                _=tokio::time::sleep(Duration::from_secs(100))=>return Ok(())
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
        body["type"] = json!("response.create");
        body["stream_id"] = json!(lane);
        if let Some((prev, items)) = continuation {
            body["previous_response_id"] = json!(prev);
            body["input"] = json!(items);
        }
        let typed: ResponsesClientEvent = serde_json::from_value(body)?;
        let (tx, rx) = oneshot::channel();
        self.tx
            .send((serde_json::to_value(typed)?, tx))
            .await
            .map_err(|_| anyhow::anyhow!("reader stopped"))?;
        match tokio::time::timeout(Duration::from_secs(90), rx).await {
            Ok(Ok(event)) => {
                let v = event?;
                if v["type"] == "response.completed" {
                    return Ok(v["response"].clone());
                }
                let code = s(&v["error"], "code");
                ensure!(
                    code == "previous_response_not_found"
                        || code == "websocket_connection_limit_reached"
                        || code == "previous_response_id_not_found",
                    "model {} {} {}",
                    v["type"],
                    code,
                    v["response"]["error"]["code"]
                );
            }
            _ => log(
                40,
                "lost socket, replaying full request over HTTP",
                json!({"lane":lane}),
            ),
        }
        request["stream"] = json!(false);
        let r = self
            .post("responses")
            .json(&request)
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        ensure!(r["status"] == "completed", "incomplete replay");
        Ok(r)
    }
}
impl Bot {
    pub async fn structured(
        &self,
        ch: &str,
        id: &str,
        system: &str,
        user: &str,
        images: &[String],
        schema: Value,
    ) -> Result<Value> {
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
        Ok(serde_json::from_str(&text(&result))?)
    }
    pub async fn check_budget(&self) -> Result<()> {
        let limit: f64 = env_or("MONTHLY_USD", "180").parse()?;
        let spent:f64=sqlx::query_scalar("select coalesce(sum(usd),0) from samebot.usage where created>=date_trunc('month',now())").fetch_one(&self.db).await?;
        ensure!(spent < limit, "monthly model limit reached");
        Ok(())
    }
    pub async fn response(
        &self,
        channel: &str,
        lane: &str,
        mut body: Value,
        prev: Option<(&str, &[Value])>,
    ) -> Result<Value> {
        let model = "gpt-6.3-astra";
        body["model"] = json!(model);
        body["store"] = json!(false);
        body["prompt_cache_options"] = json!({"mode":"explicit","ttl":"30m"});
        let start = std::time::Instant::now();
        self.check_budget().await?;
        let request = std::time::Instant::now();
        let r = self.model.generate(lane, body, prev).await?;
        let received = std::time::Instant::now();
        let cost = dollars(&r["usage"]);
        sqlx::query("insert into samebot.usage(id,channel,model,tokens,usd) values($1,$2,$3,$4,$5) on conflict do nothing")
 .bind(s(&r,"id")).bind(channel).bind(model).bind(&r["usage"]).bind(cost).execute(&self.db).await?;
        log(
            30,
            "model usage",
            json!({"channel":channel,"cost":cost,"usage":r["usage"],"id":lane,
                "budget_ms":(request-start).as_millis(),"model_ms":(received-request).as_millis(),
                "usage_write_ms":received.elapsed().as_millis()}),
        );
        Ok(r)
    }
}
pub fn text(r: &Value) -> String {
    r["output"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|v| v["type"] == "message")
        .flat_map(|v| v["content"].as_array().into_iter().flatten())
        .map(|v| s(v, "text"))
        .collect::<Vec<_>>()
        .join("\n")
}
#[test]
fn cache_prices_are_not_additive() {
    let u = json!({"input_tokens":10000,"output_tokens":500,"input_tokens_details":{"cached_tokens":6000,"cache_write_tokens":3000,"cache_write_tokens_details":{"ttl_12h_tokens":1000}}});
    assert!((dollars(&u) - 0.0704).abs() < 1e-8);
}
