//! Read a single page from Discord. Never feed these rows to backfill or memory.
use super::*;
use contract::{Caller, HistorySearch};
use discord::Discord;

const VIEW_AND_READ: u64 = (1 << 10) | (1 << 16);
const ADMIN: u64 = 1 << 3;

#[derive(Deserialize)]
struct Guild {
    id: String,
    owner_id: String,
    roles: Vec<Role>,
}
#[derive(Deserialize)]
struct Role {
    id: String,
    permissions: String,
}
#[derive(Deserialize)]
struct Member {
    roles: Vec<String>,
}
#[derive(Deserialize)]
struct Channel {
    id: String,
    guild_id: Option<String>,
    #[serde(rename = "type")]
    kind: u8,
    parent_id: Option<String>,
    permission_overwrites: Option<Vec<Overwrite>>,
}
#[derive(Deserialize)]
struct Overwrite {
    id: String,
    #[serde(rename = "type")]
    kind: u8,
    allow: String,
    deny: String,
}

impl Guild {
    fn readable(&self, user: &str, member: Member, overwrites: &[Overwrite]) -> Result<bool> {
        if user == self.owner_id {
            return Ok(true);
        }
        let mut bits = 0;
        for id in std::iter::once(&self.id).chain(&member.roles) {
            let role = self
                .roles
                .iter()
                .find(|r| r.id == *id)
                .context("missing role")?;
            bits |= role.permissions.parse::<u64>()?;
        }
        if bits & ADMIN != 0 {
            return Ok(true);
        }
        // Discord applies @everyone, combined roles (allow wins), then member.
        let mut layers = [(0u64, 0u64); 3];
        for rule in overwrites {
            let layer = match rule.kind {
                0 if rule.id == self.id => 0,
                0 if member.roles.contains(&rule.id) => 1,
                1 if rule.id == user => 2,
                0 | 1 => continue,
                _ => anyhow::bail!("unknown overwrite"),
            };
            layers[layer].0 |= rule.deny.parse::<u64>()?;
            layers[layer].1 |= rule.allow.parse::<u64>()?;
        }
        for (deny, allow) in layers {
            bits = (bits & !deny) | allow;
        }
        Ok(bits & VIEW_AND_READ == VIEW_AND_READ)
    }
}

pub(crate) fn id(s: &str) -> Result<u64> {
    ensure!(
        tools::snowflake(s) && !s.starts_with('0'),
        "invalid snowflake"
    );
    Ok(s.parse()?)
}

impl Discord {
    pub async fn authorize_history(&self, caller: Caller<'_>) -> Result<()> {
        let ch = id(caller.channel.0)?;
        let mut channel: Channel = self.get(&format!("/channels/{ch}")).await?;
        ensure!(channel.id == caller.channel.0, "wrong channel");
        let guild = caller.guild;
        if guild.is_empty() {
            ensure!(
                channel.kind == 1 && channel.guild_id.is_none(),
                "expected DM"
            );
            return Ok(());
        }
        id(guild)?;
        let user = id(caller.user.0)?;
        ensure!(channel.guild_id.as_deref() == Some(guild), "wrong guild");
        if matches!(channel.kind, 10..=12) {
            if channel.kind == 12 {
                // Private threads require membership in addition to parent permissions.
                self.get::<Value>(&format!("/channels/{ch}/thread-members/{user}"))
                    .await?;
            }
            let parent = id(channel.parent_id.as_deref().context("missing parent")?)?;
            channel = self.get(&format!("/channels/{parent}")).await?;
            ensure!(
                id(&channel.id)? == parent && channel.guild_id.as_deref() == Some(guild),
                "wrong parent"
            );
        }
        ensure!(
            matches!(channel.kind, 0 | 5 | 15 | 16),
            "unsupported channel"
        );
        let rules = channel
            .permission_overwrites
            .context("missing permissions")?;
        let info: Guild = self.get(&format!("/guilds/{guild}")).await?;
        ensure!(info.id == guild, "wrong guild");
        for actor in std::iter::once(self.id.as_str())
            .chain((caller.user.0 != self.id).then_some(caller.user.0))
        {
            let member = self
                .get(&format!("/guilds/{guild}/members/{actor}"))
                .await?;
            ensure!(info.readable(actor, member, &rules)?, "history denied");
        }
        Ok(())
    }
}

const EPOCH: i64 = 1_420_070_400_000;
pub(crate) fn boundary(date: &str) -> Result<u64> {
    let day = chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d")?;
    let millis = day
        .and_time(chrono::NaiveTime::MIN)
        .and_utc()
        .timestamp_millis();
    let delta = u64::try_from(millis - EPOCH)?;
    delta.checked_mul(1 << 22).context("date out of range")
}

pub enum Request {
    Search {
        start: u64,
        before: u64,
        content: String,
        author: Option<u64>,
    },
    Context(u64),
}

impl Request {
    pub fn search(args: &HistorySearch) -> Result<Self> {
        let start = args
            .start
            .as_deref()
            .map(boundary)
            .transpose()?
            .unwrap_or(0);
        let end = args
            .end
            .as_deref()
            .map(boundary)
            .transpose()?
            .unwrap_or(u64::MAX);
        let before = args.before.as_deref().map(id).transpose()?.unwrap_or(end);
        ensure!(start < before && before <= end, "invalid range");
        let author = args.author_id.as_deref().map(id).transpose()?;
        let terms: Vec<_> = args.keywords.iter().map(|s| s.trim()).collect();
        ensure!(
            terms.len() <= 8 && terms.iter().all(|s| !s.is_empty() && s.len() <= 128),
            "invalid keywords"
        );
        let content = terms.join(" ");
        ensure!(content.chars().count() <= 1024, "search too long");
        Ok(Self::Search {
            start,
            before,
            content,
            author,
        })
    }

    pub fn context(message: &str) -> Result<Self> {
        Ok(Self::Context(id(message)?))
    }

    async fn read(self, discord: &Discord, caller: Caller<'_>) -> Result<String> {
        if matches!(self, Self::Search { .. }) && caller.guild.is_empty() {
            return Ok(
                "Discord search requires a server channel or thread. DM search unavailable.".into(),
            );
        }
        discord.authorize_history(caller).await?;
        match &self {
            Self::Context(anchor) => {
                let rows = discord
                    .get(&format!(
                        "/channels/{}/messages?limit=11&around={anchor}",
                        caller.channel.0
                    ))
                    .await?;
                self.render(caller, rows, None)
            }
            Self::Search {
                start,
                before,
                content,
                author,
            } => {
                let query = SearchQuery {
                    channel_id: caller.channel.0,
                    author_id: *author,
                    content: (!content.is_empty()).then_some(content),
                    // Discord's min_id and max_id are both exclusive.
                    min_id: start.checked_sub(1),
                    max_id: (*before != u64::MAX).then_some(*before),
                    limit: PAGE,
                    sort_by: "timestamp",
                    sort_order: "desc",
                };
                let response = discord.search_messages(caller.guild, &query).await?;
                match response.status().as_u16() {
                    202 => {
                        log(
                            Log::HistoryLimited,
                            json!({"status":202,"error":"Discord indexing"}),
                        );
                        return Ok(
                            "Discord is still indexing after retries. Coverage is incomplete. Use other evidence and leave further native Discord searches for later."
                                .into(),
                        );
                    }
                    429 => {
                        log(
                            Log::HistoryLimited,
                            json!({"status":429,"error":"Discord rate limited"}),
                        );
                        return Ok(
                            "Discord search is rate limited after retries. Coverage is incomplete. Use other evidence and leave further native Discord searches for later."
                                .into(),
                        );
                    }
                    200 => (),
                    _ => {
                        response
                            .error_for_status()
                            .map_err(reqwest::Error::without_url)?;
                        anyhow::bail!("unexpected Discord search status")
                    }
                }
                let page: SearchPage =
                    response.json().await.map_err(reqwest::Error::without_url)?;
                ensure!(page.messages.len() <= PAGE, "oversized search page");
                let mut rows = Vec::new();
                for mut group in page.messages {
                    ensure!(group.len() == 1, "ambiguous search hit");
                    rows.push(group.remove(0));
                }
                self.render(
                    caller,
                    rows,
                    Some((page.total_results, page.doing_deep_historical_index)),
                )
            }
        }
    }

    fn render(
        self,
        caller: Caller<'_>,
        rows: Vec<Row>,
        metadata: Option<(usize, bool)>,
    ) -> Result<String> {
        let ch = caller.channel.0;
        let guild = if caller.guild.is_empty() {
            "@me"
        } else {
            caller.guild
        };
        let mut lines = vec![];
        let mut last = u64::MAX;
        let mut anchor_seen = false;
        ensure!(rows.len() <= 11, "oversized page");
        for row in rows {
            let key = id(&row.id)?;
            ensure!(
                row.channel_id == ch
                    && row.guild_id.as_deref().is_none_or(|g| g == caller.guild)
                    && key < last,
                "unexpected history page"
            );
            last = key;
            let author_id = id(&row.author.id)?;
            match &self {
                Self::Search {
                    start,
                    before,
                    author,
                    ..
                } => {
                    ensure!(
                        (*start..*before).contains(&key) && author.is_none_or(|a| a == author_id),
                        "unexpected search hit"
                    );
                }
                Self::Context(anchor) => anchor_seen |= key == *anchor,
            }
            if row.content.contains("sk-ant-") || row.author.username.contains("sk-ant-") {
                lines.push("Protected message omitted. Coverage incomplete.".to_owned());
                continue;
            }
            let body = row.content.split_whitespace().collect::<Vec<_>>().join(" ");
            let snippet = if body.chars().count() > 240 {
                format!("{}…", clip(&body, 240))
            } else {
                body
            };
            lines.push(format!("{} · {} ({author_id}) · {snippet}\nhttps://discord.com/channels/{guild}/{ch}/{key}", row.timestamp, row.author.username));
        }
        let heading = match self {
            Self::Context(_) => {
                ensure!(anchor_seen, "missing anchor");
                log(
                    Log::HistoryPage,
                    json!({"tool":"history_context","rows":lines.len()}),
                );
                lines.reverse();
                "Nearby messages (oldest first)".into()
            }
            Self::Search { start, .. } => {
                let (total, indexing) = metadata.context("missing search metadata")?;
                let count = lines.len();
                log(
                    Log::HistoryPage,
                    json!({"tool":"search_history","rows":count,"indexing":indexing,"matches":total}),
                );
                let mut status =
                    format!("Discord search · {count} returned · approximately {total} matches");
                if indexing {
                    status.push_str(" · Partial coverage while indexing");
                }
                if count != total || count == PAGE {
                    status.push_str(" · Partial coverage");
                    if count > 0 && last > start {
                        status.push_str(&format!(" · continue with before={last}"));
                    } else {
                        status.push_str(" · no safe cursor");
                    }
                }
                status
            }
        };
        lines.insert(0, heading);
        Ok(lines.join("\n"))
    }
}

const PAGE: usize = 8;

#[derive(serde::Serialize)]
struct SearchQuery<'a> {
    channel_id: &'a str,
    author_id: Option<u64>,
    content: Option<&'a str>,
    min_id: Option<u64>,
    max_id: Option<u64>,
    limit: usize,
    sort_by: &'static str,
    sort_order: &'static str,
}

#[derive(Deserialize)]
struct SearchPage {
    messages: Vec<Vec<Row>>,
    total_results: usize,
    doing_deep_historical_index: bool,
}

#[derive(Deserialize)]
struct Row {
    guild_id: Option<String>,
    id: String,
    channel_id: String,
    author: wire::User,
    content: String,
    timestamp: String,
}

impl Bot {
    pub async fn discord_history(&self, caller: Caller<'_>, request: Result<Request>) -> Value {
        let Ok(request) = request else {
            log(
                Log::HistoryFailed,
                json!({"error":"invalid history filters"}),
            );
            return json!(
                "Invalid history filters. Check UTC date range, keywords and numeric IDs."
            );
        };
        guarded(request.read(&self.discord, caller)).await
    }
}

// All interactive history reads use the same deadline and redacted failures.
// Never propagate response bodies, request URLs or caller-supplied data to logs.
pub async fn guarded<T: serde::Serialize>(read: impl Future<Output = Result<T>>) -> Value {
    match tokio::time::timeout(Duration::from_secs(12), read).await {
        Ok(Ok(page)) => json!(page),
        Ok(Err(e)) => {
            log(Log::HistoryFailed, json!({"error":reason(&e)}));
            json!(
                "History unavailable. Access, message or Discord response could not be verified. Coverage is incomplete."
            )
        }
        Err(_) => {
            log(Log::HistoryFailed, json!({"error":"timeout"}));
            json!("History timed out. Coverage is incomplete.")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use contract::{ChannelId, UserId};

    const CALLER: Caller<'static> = Caller {
        channel: ChannelId("2"),
        guild: "1",
        user: UserId("3"),
    };

    fn row(key: u64, author: u64, content: &str) -> Row {
        serde_json::from_value(json!({"channel_id":"2","id":key.to_string(),"author":{"id":author.to_string(),"username":"reader"},"content":content,"timestamp":"2025-01-01T00:00:00Z"})).unwrap()
    }

    fn search() -> HistorySearch {
        HistorySearch {
            start: None,
            end: None,
            keywords: vec!["pine".into(), "Blue".into()],
            author_id: Some("3".into()),
            before: None,
        }
    }

    #[test]
    fn date_bounds_and_filters() {
        let mut args = search();
        args.start = Some("2025-01-01".into());
        args.end = Some("2025-01-02".into());
        let midnight = (1_735_689_600_000u64 - EPOCH as u64) << 22;
        let Request::Search { before, .. } = Request::search(&args).unwrap() else {
            unreachable!()
        };
        assert_eq!(before, midnight + (86_400_000u64 << 22));
        let render = |hit| {
            Request::search(&args)
                .unwrap()
                .render(CALLER, vec![hit], Some((1, false)))
        };
        assert!(render(row(midnight, 3, "Discord token match")).is_ok());
        assert!(render(row(midnight - 1, 3, "early")).is_err());
        assert!(render(row(before, 3, "late")).is_err());
        assert!(render(row(midnight, 4, "wrong author")).is_err());
        args.before = Some("../other".into());
        assert!(Request::search(&args).is_err());
        args.before = None;
        args.end = args.start.clone();
        assert!(Request::search(&args).is_err());
    }

    #[test]
    fn search_does_not_infer_completion_from_short_pages() {
        let render = |rows, total, indexing| {
            Request::search(&search())
                .unwrap()
                .render(CALLER, rows, Some((total, indexing)))
                .unwrap()
        };
        assert!(render(vec![row(5, 3, "hit")], 12, false).contains("before=5"));
        let empty = render(vec![], 2, false);
        assert!(empty.contains("Partial") && !empty.contains("before="));
        assert!(render(vec![], 0, true).contains("indexing"));
    }

    #[test]
    fn context_requires_visible_anchor_in_current_channel() {
        let context = || Request::context("5").unwrap();
        assert!(
            context()
                .render(CALLER, vec![row(6, 3, "other")], None)
                .is_err()
        );
        let mut wrong = row(5, 3, "other");
        wrong.channel_id = "4".into();
        assert!(context().render(CALLER, vec![wrong], None).is_err());
        let result = context()
            .render(
                CALLER,
                vec![
                    row(6, 3, "after"),
                    row(5, 3, "anchor"),
                    row(4, 3, "earlier"),
                ],
                None,
            )
            .unwrap();
        assert!(result.contains("https://discord.com/channels/1/2/5"));
        assert!(result.find("earlier").unwrap() < result.find("after").unwrap());
    }

    #[test]
    fn channel_denials_and_combined_roles() {
        let guild: Guild=serde_json::from_value(json!({"id":"1","owner_id":"9","roles":[
            {"id":"1","permissions":"66560"},{"id":"5","permissions":"0"},{"id":"6","permissions":"0"}
        ]})).unwrap();
        let rules: Vec<Overwrite> = serde_json::from_value(json!([
            {"id":"1","type":0,"deny":"65536","allow":"0"},
            {"id":"5","type":0,"deny":"0","allow":"65536"},
            {"id":"6","type":0,"deny":"65536","allow":"0"},
            {"id":"3","type":1,"deny":"1024","allow":"0"}
        ]))
        .unwrap();
        let member = || Member {
            roles: vec!["5".into(), "6".into()],
        };
        assert!(!guild.readable("3", member(), &rules[..1]).unwrap());
        assert!(guild.readable("3", member(), &rules[..3]).unwrap());
        assert!(!guild.readable("3", member(), &rules).unwrap());
    }
}
