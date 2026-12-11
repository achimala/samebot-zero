use anyhow::{Result, bail, ensure};
use async_openai::types::responses::websocket::{ResponsesClientEvent, ResponsesServerEvent};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::{connect_async, tungstenite::client::IntoClientRequest};

fn request(lane: &str, input: Value) -> Value {
    json!({"type":"response.create","model":"gpt-6.3-astra","stream_id":lane,
 "input":input,"store":false,"max_output_tokens":512,"prompt_cache_options":{"ttl":"30m","mode":"explicit"}})
}
#[tokio::main]
async fn main() -> Result<()> {
    tokio::time::timeout(std::time::Duration::from_secs(75), run()).await?
}
async fn run() -> Result<()> {
    let prefix = json!({"role":"developer","type":"message","content":[{"type":"input_text","text":"Synthetic reference. ".repeat(500),"prompt_cache_breakpoint":{"mode":"explicit","ttl":"12h"}}]});
    let recent = json!({"role":"developer","type":"message","content":[{
        "type":"input_text","text":"Recent context. ".repeat(200),
        "prompt_cache_breakpoint":{"mode":"explicit","ttl":"30m"}
    }]});
    let mut history = json!([prefix,recent,{"role":"user","content":"Use lookup once. Reply with just its result."}]);
    let mut a = request("alpha", history.clone());
    a["tools"] = json!([{"type":"function","name":"lookup","parameters":{"type":"object","properties":{},"additionalProperties":false,"required":[]},"strict":true}]);
    a["tool_choice"] = json!({"type":"function","name":"lookup"});
    let b = request(
        "beta",
        json!([{"role":"user","content":"Reply with only BETA"}]),
    );
    // Pass 0 continues incrementally. Pass 1 simulates losing the socket
    // after persisting the tool result but before receiving the answer.
    for pass in 0..2 {
        let mut req = "wss://api.openai.com/v1/responses".into_client_request()?;
        req.headers_mut().insert(
            "Authorization",
            format!("Bearer {}", std::env::var("OPENAI_API_KEY")?).parse()?,
        );
        let (mut ws, _) = connect_async(req).await?;
        let mut pending = if pass == 0 {
            vec![a.clone(), b.clone()]
        } else {
            vec![request("alpha", history.clone())]
        };
        if pass == 1 {
            pending[0]["tools"] = a["tools"].clone();
        }
        let mut done = std::collections::HashSet::new();
        while done.len() < if pass == 0 { 2 } else { 1 } {
            for body in pending.drain(..) {
                let body = match serde_json::from_value::<ResponsesClientEvent>(body.clone()) {
                    Ok(evt) => {
                        let typed = serde_json::to_value(evt)?;
                        println!(
                            "ttl {} breakpoint {} lane {}",
                            typed["prompt_cache_options"],
                            typed["input"][0]["content"][0]["prompt_cache_breakpoint"],
                            typed["stream_id"]
                        );
                        typed
                    }
                    Err(e) => bail!("typed request {e}"),
                };
                ws.send(body.to_string().into()).await?;
            }
            let msg = ws.next().await.ok_or_else(|| anyhow::anyhow!("closed"))??;
            if !msg.is_text() {
                continue;
            }
            let v: Value = serde_json::from_str(msg.to_text()?)?;
            if v["type"] != "error" {
                serde_json::from_value::<ResponsesServerEvent>(v.clone())?;
            }
            match v["type"].as_str() {
                Some("response.completed") => {
                    let r = &v["response"];
                    let lane = v["stream_id"].as_str().unwrap_or("");
                    println!(
                        "{pass} {lane} {} in {} out",
                        r["usage"]["input_tokens"], r["usage"]["output_tokens"]
                    );
                    println!("{}", r["usage"]["input_tokens_details"]);
                    let output = r["output"].as_array().unwrap();
                    if let Some(call) = output.iter().find(|i| i["type"] == "function_call") {
                        ensure!(
                            lane == "alpha"
                                && history.as_array().unwrap().len() == 3
                                && call["name"] == "lookup"
                        );
                        let result = json!({"type":"function_call_output","call_id":call["call_id"],"output":"PLUM"});
                        history.as_array_mut().unwrap().extend(output.clone());
                        history.as_array_mut().unwrap().push(result.clone());
                        let mut next = request(lane, json!([result]));
                        next["tools"] = a["tools"].clone();
                        next["previous_response_id"] = r["id"].clone();
                        pending.push(next);
                    } else {
                        let answer = output.last().unwrap()["content"][0]["text"]
                            .as_str()
                            .unwrap_or("");
                        ensure!(
                            matches!((lane, answer.trim()), ("alpha", "PLUM") | ("beta", "BETA")),
                            "unexpected {lane} {answer}"
                        );
                        ensure!(done.insert(lane.to_owned()));
                    }
                }
                Some("error" | "response.failed" | "response.incomplete") => {
                    bail!("{} {} {}", v["type"], v["error"], v["response"]["error"])
                }
                _ => {}
            }
        }
        ensure!(history.as_array().unwrap().len() > 3);
        if pass == 0 {
            // Only the journal survives. The tool must not run again.
            history = serde_json::from_slice(&serde_json::to_vec(&history)?)?;
        }
        ws.close(None).await?;
    }
    Ok(())
}
