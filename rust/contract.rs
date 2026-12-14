//! The wire contract for the model, the executor and scripted Fakecord turns.
use super::*;
use schemars::{JsonSchema, generate::SchemaSettings};
use serde::{Deserialize, Serialize};

#[derive(Deserialize, JsonSchema)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(tag = "tool", content = "input", rename_all = "snake_case")]
pub enum Tool {
    /// Generate and post media. Name people to use group reference photos. Use the computer for charts.
    GenerateMedia(Media),
    /// Inspect images on a previous message in this conversation.
    ReadImages { message_id: MessageId },
    /// React to a message with a Unicode emoji or a server emoji name.
    React {
        message_id: MessageId,
        emoji: String,
    },
    /// Save or replace a durable channel note under a stable name.
    Remember { name: String, text: String },
    /// Search channel history and notes. A file path reads the named note.
    SearchMemory { query: String },
    /// Publish a public GitHub issue on explicit request. Omit private and identifying details.
    FileIssue { title: String, description: String },
    /// Implement an explicitly requested change. In a review thread this revises the current PR.
    StartFix(Fix),
    /// Start a longer research or analysis job. Returns immediately.
    Research { task: String },
    /// Post a private account management button. Never request credentials in chat.
    CodingAccount {},
    /// Inspect jobs in this conversation.
    JobStatus {},
    /// Read filtered worker logs, deployment events or Claude account diagnostics.
    ReadLogs(Logs),
    /// Wake yourself in this conversation with the normal tools. List for IDs or check monthly usage.
    Schedule { request: Schedule },
    /// Post a random quote, search quotes, show context or remove an exact quote.
    Scrapbook {
        action: ScrapAction,
        query: Option<String>,
    },
    /// Finish this wake without sending a Discord reply.
    StaySilent {},
}

#[derive(Deserialize, JsonSchema)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct MessageId(pub String);
#[derive(Clone, Copy)]
pub struct ChannelId<'a>(pub &'a str);
#[derive(Clone, Copy)]
pub struct UserId<'a>(pub &'a str);

#[derive(Clone, Copy)]
pub struct Caller<'a> {
    pub user: UserId<'a>,
    pub channel: ChannelId<'a>,
    pub guild: &'a str,
}

#[derive(Deserialize, JsonSchema)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct Fix {
    pub task: String,
    pub issue: Option<u32>,
}

#[derive(Deserialize, JsonSchema)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct Media {
    pub kind: MediaKind,
    /// One focused scene. Name people by their chat names.
    pub prompt: String,
    pub aspect_ratio: Option<Aspect>,
    /// Source message for an edit or animation.
    pub edit_message_id: Option<MessageId>,
}

#[derive(Deserialize, Serialize, JsonSchema, Copy, Clone, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum MediaKind {
    Img,
    Emoji,
    Gif,
    GifEmoji,
    Video,
}
impl MediaKind {
    pub fn emoji(self) -> bool {
        matches!(self, Self::Emoji | Self::GifEmoji)
    }
    pub fn animated(self) -> bool {
        matches!(self, Self::Gif | Self::GifEmoji)
    }
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum Aspect {
    #[serde(rename = "1:1")]
    Square,
    #[serde(rename = "2:3")]
    Portrait,
    #[serde(rename = "3:2")]
    Landscape,
    #[serde(rename = "3:4")]
    Tall,
    #[serde(rename = "4:3")]
    Standard,
    #[serde(rename = "9:16")]
    Vertical,
    #[serde(rename = "16:9")]
    Wide,
    #[serde(rename = "21:9")]
    Cinema,
}

#[derive(Deserialize, JsonSchema)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum ScrapAction {
    Random,
    Search,
    Context,
    Delete,
}

#[derive(Deserialize, JsonSchema, PartialEq, Eq, Copy, Clone, Default)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum LogKind {
    #[default]
    Logs,
    Events,
    Accounts,
}

#[derive(Deserialize, JsonSchema, PartialEq, Eq, Default)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum Level {
    #[default]
    All,
    Warn,
    Error,
}

#[derive(Deserialize, JsonSchema)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct Logs {
    #[serde(default)]
    pub kind: LogKind,
    pub minutes: Option<i32>,
    pub start: Option<String>,
    pub end: Option<String>,
    #[serde(default)]
    pub level: Level,
    pub query: Option<String>,
    pub limit: Option<i32>,
}

#[derive(
    Deserialize, Serialize, JsonSchema, sqlx::Type, Debug, Copy, Clone, PartialEq, Eq, Default,
)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "text", rename_all = "lowercase")]
pub enum Cadence {
    #[default]
    Once,
    Daily,
    Weekdays,
    Weekly,
    Monthly,
}

#[derive(Deserialize, JsonSchema)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct Plan {
    /// Preserve the goal and any conditions for staying silent.
    pub task: String,
    /// First local occurrence YYYY-MM-DDTHH:MM.
    pub at: String,
    /// IANA time zone, default America/Los_Angeles.
    pub timezone: Option<String>,
    pub repeat: Option<Cadence>,
    /// Occurrences including first. Null for ongoing.
    pub count: Option<i32>,
    /// True for your own initiative, false for a user request.
    pub proactive: bool,
}

#[derive(Deserialize, JsonSchema)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(tag = "action", rename_all = "lowercase")]
pub enum Schedule {
    Create {
        plan: Plan,
    },
    Replace {
        #[cfg_attr(test, ts(type = "number"))]
        id: i64,
        plan: Plan,
    },
    Cancel {
        #[cfg_attr(test, ts(type = "number"))]
        id: i64,
    },
    List,
    Usage,
}

// OpenAI strict tools require every property, including nullable ones.
fn strict(schema: &mut Value) {
    let Some(obj) = schema.as_object_mut() else {
        return;
    };
    obj.remove("$schema");
    obj.remove("format");
    if let Some(items) = obj.get_mut("items") {
        strict(items)
    }
    obj.remove("default");
    if let Some(tag) = obj.remove("const") {
        obj.insert("enum".into(), json!([tag]));
    }
    if let Some(variants) = obj.remove("oneOf") {
        obj.insert("anyOf".into(), variants);
    }
    if let Some(choices) = obj.get_mut("anyOf").and_then(Value::as_array_mut) {
        for choice in choices {
            strict(choice)
        }
    }
    if obj.get("type") == Some(&json!("object")) {
        let props = obj
            .entry("properties")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .unwrap();
        for property in props.values_mut() {
            strict(property)
        }
        let keys = json!(props.keys().collect::<Vec<_>>());
        obj.insert("required".into(), keys);
        obj.insert("additionalProperties".into(), json!(false));
    }
}

fn schema<T: JsonSchema>() -> Value {
    let mut settings = SchemaSettings::default();
    settings.inline_subschemas = true;
    json!(settings.into_generator().into_root_schema_for::<T>())
}
pub fn output_schema<T: JsonSchema>() -> Value {
    let mut schema = schema::<T>();
    strict(&mut schema);
    schema
}
pub fn definitions(home: bool, scheduled: bool) -> Vec<Value> {
    static TOOLS: std::sync::LazyLock<Vec<Value>> = std::sync::LazyLock::new(|| {
        schema::<Tool>()["oneOf"]
            .as_array()
            .expect("Tool is a tagged enum")
            .iter()
            .map(|variant| {
                let properties = &variant["properties"];
                let mut parameters = properties["input"].clone();
                strict(&mut parameters);
                json!({
                    "type":"function", "strict":true,
                    "name":properties["tool"]["const"],
                    "description":variant["description"],
                    "parameters":parameters
                })
            })
            .collect()
    });
    std::iter::once(json!({"type":"web_search"}))
        .chain(
            TOOLS
                .iter()
                .filter(|tool| {
                    (home || tool["name"] != "scrapbook")
                        && (scheduled || tool["name"] != "stay_silent")
                })
                .cloned(),
        )
        .collect()
}

#[test]
fn fakecord_contract() {
    use ts_rs::TS;
    let mut out = String::from(
        "// Generated from rust/contract.rs. Run UPDATE_TOOLS=1 cargo test fakecord_contract.\n",
    );
    for decl in [
        MessageId::decl(),
        Aspect::decl(),
        MediaKind::decl(),
        Media::decl(),
        Fix::decl(),
        LogKind::decl(),
        Level::decl(),
        Logs::decl(),
        ScrapAction::decl(),
        Cadence::decl(),
        Plan::decl(),
        Schedule::decl(),
        Tool::decl(),
    ] {
        out.push_str(&format!("export {decl}\n"));
    }
    let out = out
        .lines()
        .map(str::trim_end)
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    let path = "src/fakecord/tools.generated.ts";
    if env::var_os("UPDATE_TOOLS").is_some() {
        std::fs::write(path, &out).unwrap()
    }
    assert_eq!(std::fs::read_to_string(path).unwrap(), out);
}

impl Tool {
    pub fn decode(name: &str, arguments: &Value) -> Result<Self> {
        let input: Value =
            serde_json::from_str(arguments.as_str().context("missing tool arguments")?)?;
        Ok(serde_json::from_value(json!({"tool":name,"input":input}))?)
    }
}
#[test]
fn strict_tool_schemas() {
    let tools = definitions(true, true);
    for t in &tools[1..] {
        assert!(t["name"].is_string() && t["description"].is_string(), "{t}");
        let p = &t["parameters"];
        assert_eq!(p["additionalProperties"], false, "{t}");
        assert_eq!(
            p["required"].as_array().unwrap().len(),
            p["properties"].as_object().unwrap().len()
        );
        assert!(!p.to_string().contains("$ref"));
    }
    assert_eq!(tools.len(), definitions(false, false).len() + 2);
    assert!(Tool::decode("schedule", &json!(r#"{"request":{"action":"cancel"}}"#)).is_err());
    assert!(
        Tool::decode(
            "schedule",
            &json!(r#"{"request":{"action":"cancel","id":1}}"#)
        )
        .is_ok()
    );
    assert!(Tool::decode("remember", &json!(r#"{"name":"missing"}"#)).is_err());
}
