//! Discord fields consumed by the worker. Keep the original gateway payload in the queue.
use serde::Deserialize;
use std::collections::HashMap;

#[derive(Deserialize)]
pub struct User {
    pub id: String,
    pub username: String,
    pub global_name: Option<String>,
    #[serde(default)]
    pub bot: bool,
    pub member: Option<Nickname>,
}
impl User {
    pub fn display(&self) -> &str {
        self.global_name.as_deref().unwrap_or(&self.username)
    }
}
#[derive(Deserialize)]
pub struct Nickname {
    pub nick: Option<String>,
}
#[derive(Deserialize)]
pub struct Member {
    pub user: User,
}
#[derive(Deserialize)]
pub struct Attachment {
    pub url: String,
    #[serde(default)]
    pub filename: String,
    pub description: Option<String>,
    pub content_type: Option<String>,
}
impl Attachment {
    pub fn image(&self) -> bool {
        self.content_type
            .as_deref()
            .is_some_and(|mime| mime.starts_with("image/"))
    }
}
#[derive(Deserialize)]
pub struct Reference {
    pub message_id: Option<String>,
    pub channel_id: Option<String>,
}
#[derive(Deserialize)]
pub struct Named {
    pub id: String,
    pub name: String,
}
#[derive(Deserialize)]
pub struct Emoji {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub animated: bool,
}
#[derive(Deserialize)]
pub struct Message {
    pub id: String,
    pub channel_id: String,
    #[serde(default)]
    pub guild_id: String,
    #[serde(rename = "type", default)]
    pub kind: u8,
    pub author: User,
    pub member: Option<Nickname>,
    pub content: String,
    pub timestamp: Option<String>,
    pub edited_timestamp: Option<String>,
    pub message_reference: Option<Reference>,
    pub referenced_message: Option<Box<Message>>,
    #[serde(default)]
    pub attachments: Vec<Attachment>,
    #[serde(default)]
    pub mentions: Vec<User>,
    #[serde(default)]
    pub mention_channels: Vec<Named>,
    #[serde(default)]
    pub components: Vec<Row>,
}
#[derive(Deserialize)]
pub struct Interaction {
    pub id: String,
    pub token: String,
    #[serde(rename = "type")]
    pub kind: u8,
    pub channel_id: String,
    #[serde(default)]
    pub guild_id: String,
    pub member: Option<Member>,
    pub user: Option<User>,
    pub data: Command,
    pub message: Option<Message>,
}
impl Interaction {
    pub fn actor(&self) -> anyhow::Result<&User> {
        self.member
            .as_ref()
            .map(|m| &m.user)
            .or(self.user.as_ref())
            .ok_or_else(|| anyhow::anyhow!("missing interaction user"))
    }
}
#[derive(Deserialize, serde::Serialize, Copy, Clone, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CommandName {
    Debug,
    Coding,
    RememberImage,
    #[serde(untagged)]
    Media(crate::contract::MediaKind),
}
#[derive(Deserialize)]
pub struct Command {
    pub name: Option<CommandName>,
    #[serde(default)]
    pub custom_id: String,
    #[serde(default)]
    pub options: Vec<OptionValue>,
    #[serde(default)]
    pub components: Vec<Row>,
    pub resolved: Option<Resolved>,
}
#[derive(Deserialize)]
pub struct Resolved {
    #[serde(default)]
    pub attachments: HashMap<String, Attachment>,
}
#[derive(Deserialize)]
#[serde(tag = "name", content = "value", rename_all = "snake_case")]
pub enum OptionValue {
    Name(String),
    Image(String),
    Reference(String),
    Prompt(String),
    AspectRatio(crate::contract::Aspect),
    Frames(u64),
    Fps(u64),
    LoopDelay(u64),
}
#[derive(Deserialize)]
pub struct Row {
    pub component: Option<Component>,
    #[serde(default)]
    pub components: Vec<Component>,
}
#[derive(Deserialize)]
pub struct Component {
    pub custom_id: Option<String>,
    pub value: Option<String>,
    #[serde(default)]
    pub values: Vec<String>,
}
#[derive(Deserialize)]
pub struct Reaction {
    pub channel_id: String,
    #[serde(default)]
    pub guild_id: String,
    pub message_id: String,
    pub user_id: String,
    pub member: Option<Member>,
    pub emoji: ReactionEmoji,
}
#[derive(Deserialize)]
pub struct ReactionEmoji {
    pub id: Option<String>,
    pub name: Option<String>,
}
impl ReactionEmoji {
    pub fn label(&self) -> Option<String> {
        let name = self.name.as_deref().filter(|s| !s.is_empty())?;
        Some(if self.id.is_some() {
            format!(":{name}:")
        } else {
            name.to_owned()
        })
    }
}
#[derive(Deserialize)]
pub struct ReactionRemoveAll {
    pub channel_id: String,
    #[serde(default)]
    pub guild_id: String,
    pub message_id: String,
}
#[derive(Deserialize)]
pub struct ReactionRemoveEmoji {
    pub channel_id: String,
    #[serde(default)]
    pub guild_id: String,
    pub message_id: String,
    pub emoji: ReactionEmoji,
}
#[derive(Deserialize)]
pub struct Id {
    pub id: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn missing_identity_and_wrong_content_are_errors() {
        let mut message =
            json!({"id":"1","channel_id":"2","author":{"username":"alice"},"content":""});
        assert!(Message::deserialize(&message).is_err());
        message["author"]["id"] = json!("3");
        assert!(Message::deserialize(&message).is_ok());
        message["content"] = json!(42);
        assert!(Message::deserialize(&message).is_err());
    }

    #[test]
    fn discord_options_have_real_types() {
        let option =
            |value| json!({"name":"gif","options":[{"name":"frames","type":4,"value":value}]});
        let command = Command::deserialize(option(json!(18))).unwrap();
        assert!(matches!(
            command.options.as_slice(),
            [OptionValue::Frames(18)]
        ));
        assert!(Command::deserialize(option(json!("18"))).is_err());
    }

    #[test]
    fn reaction_emoji_labels_unicode_and_custom() {
        let unicode: ReactionEmoji =
            serde_json::from_value(json!({"id": null, "name": "👍"})).unwrap();
        assert_eq!(unicode.label().as_deref(), Some("👍"));
        let custom: ReactionEmoji =
            serde_json::from_value(json!({"id": "123", "name": "hat"})).unwrap();
        assert_eq!(custom.label().as_deref(), Some(":hat:"));
        let empty: ReactionEmoji = serde_json::from_value(json!({"id": null, "name": ""})).unwrap();
        assert_eq!(empty.label(), None);
        let missing: ReactionEmoji = serde_json::from_value(json!({"id": null})).unwrap();
        assert_eq!(missing.label(), None);
    }
}
