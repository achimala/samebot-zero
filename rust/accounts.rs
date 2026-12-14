//! The gateway issues one-time invitations. Only the separate HTTPS service handles credentials.
use super::*;
use Failure::*;
use axum::{
    Form, Router,
    extract::{DefaultBodyLimit, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{Html, IntoResponse, Redirect, Response},
    routing::get,
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
};
use sha2::{Digest, Sha256};

fn random<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| anyhow::anyhow!("randomness unavailable"))?;
    Ok(bytes)
}
fn token() -> Result<String> {
    Ok(URL_SAFE_NO_PAD.encode(random::<32>()?))
}
fn digest(value: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(value))
}
fn cipher() -> Result<aead::LessSafeKey> {
    let bytes = STANDARD.decode(required("CODING_ENCRYPTION_KEY")?)?;
    Ok(aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_256_GCM, &bytes)
            .map_err(|_| anyhow::anyhow!("invalid coding key"))?,
    ))
}
fn context(actor: &str) -> aead::Aad<String> {
    aead::Aad::from(format!("samebot:claude:{actor}"))
}
fn seal(actor: &str, secret: &str) -> Result<Vec<u8>> {
    let nonce = random::<12>()?;
    let mut data = secret.as_bytes().to_vec();
    cipher()?
        .seal_in_place_append_tag(
            aead::Nonce::assume_unique_for_key(nonce),
            context(actor),
            &mut data,
        )
        .map_err(|_| anyhow::anyhow!("cannot encrypt"))?;
    Ok([nonce.as_slice(), &data].concat())
}
pub fn open(actor: &str, mut data: Vec<u8>) -> Result<String> {
    ensure!(data.len() > 12, "invalid credential");
    let (prefix, data) = data.split_at_mut(12);
    let plaintext = cipher()?
        .open_in_place(
            aead::Nonce::try_assume_unique_for_key(prefix).unwrap(),
            context(actor),
            data,
        )
        .map_err(|_| anyhow::anyhow!("cannot decrypt"))?;
    Ok(std::str::from_utf8(plaintext)?.to_string())
}
pub fn origin(test: bool) -> Result<String> {
    let base = required("CODING_ORIGIN")?;
    let url = reqwest::Url::parse(&base)?;
    ensure!(
        url.origin().ascii_serialization() == base
            && (url.scheme() == "https" || (test && base.starts_with("http://127.0.0.1:"))),
        "invalid coding origin"
    );
    Ok(base)
}
async fn ticket(
    db: &PgPool,
    actor: &str,
    phase: &str,
    secret: &str,
    request: Option<&Value>,
) -> Result<(), sqlx::Error> {
    sqlx::query!(
        "insert into samebot.link_tickets(digest,actor,phase,request) values($1,$2,$3,$4)",
        digest(secret),
        actor,
        phase,
        request
    )
    .execute(db)
    .await?;
    Ok(())
}
async fn consume(
    db: &PgPool,
    phase: &str,
    secret: &str,
) -> Result<(String, Option<Value>), Failure> {
    sqlx::query!("delete from samebot.link_tickets where digest=$1 and phase=$2 and expires>now() returning actor,request",digest(secret),phase).map(|r|(r.actor,r.request)).fetch_optional(db).await?.ok_or(Expired)
}
impl Bot {
    pub async fn coding_button(&self, ch: &str) -> Result<Value> {
        if origin(self.test).is_err() {
            return Ok(json!(
                "Account setup isn't configured yet. Never paste keys into Discord."
            ));
        }
        self.discord.api(reqwest::Method::POST,&format!("/channels/{ch}/messages"),json!({"content":"Manage your own coding account. Never paste a key in chat.","components":[{"type":1,"components":[{"type":2,"style":1,"label":"Coding account","custom_id":"coding:account"}]}]})).await?;
        Ok(json!(
            "Posted a button. Click it to get a private setup link."
        ))
    }
    pub async fn connect_for(
        &self,
        ch: &str,
        actor: &str,
        request: funding::Proposal,
    ) -> Result<Value> {
        let id = &request.id;
        ticket(&self.db, actor, "request", id, Some(&json!(request))).await?;
        self.discord.api(reqwest::Method::POST, &format!("/channels/{ch}/messages"), json!({
            "content":"Connect Claude to run this change. Sign in with Discord and add a Claude Console API key on the private page. Come back here to review the cost and approve. Never paste a key in chat.",
            "components":[{"type":1,"components":[{"type":2,"style":1,"label":"Connect Claude","custom_id":format!("coding:connect:{id}")}]}]
        })).await?;
        Ok(json!(
            "Click Connect Claude within 10 minutes. I'll keep this request for your approval."
        ))
    }
    pub async fn invite(&self, actor: &str, ch: &str, request_id: Option<&str>) -> Result<String> {
        ensure!(!actor.is_empty(), "missing actor");
        let Ok(base) = origin(self.test) else {
            return Ok("Account setup isn't configured yet.".into());
        };
        cipher()?;
        sqlx::query!("delete from samebot.link_tickets where expires<=now()")
            .execute(&self.db)
            .await?;
        let secret = token()?;
        let request = if let Some(id) = request_id {
            let draft = sqlx::query_scalar!(r#"select request as "request!" from samebot.link_tickets where digest=$1 and actor=$2
                 and phase='request' and request->>'channel'=$3 and expires>now()"#,digest(id),actor,ch)
            .fetch_optional(&self.db)
            .await?;
            if draft.is_none() {
                return Ok("Only the requester can use this button within 10 minutes. Ask again if it expired.".into());
            }
            draft
        } else {
            None
        };
        ticket(&self.db, actor, "invite", &secret, request.as_ref()).await?;
        Ok(format!(
            "[Manage your coding account](<{base}/connect?t={secret}>) · private, expires in 10 minutes. Never send keys in Discord."
        ))
    }
}
#[derive(Clone)]
struct Web {
    db: PgPool,
    http: reqwest::Client,
    test: bool,
    origin: String,
    discord: String,
    app_id: String,
    secret: String,
    authorize: reqwest::Url,
}
impl Web {
    async fn challenge(
        &self,
        actor: &str,
        phase: &str,
        session: &str,
        request: Option<&Value>,
    ) -> Result<String, Failure> {
        let nonce = token().map_err(|_| Encryption)?;
        ticket(
            &self.db,
            actor,
            phase,
            &format!("{session}.{nonce}"),
            request,
        )
        .await?;
        Ok(nonce)
    }
}
type Page = std::result::Result<Response, Failure>;
// Only these codes may cross from the private account service into Discord.
#[derive(Debug, Clone, Copy, serde::Serialize, serde::Deserialize)]
pub enum Failure {
    Expired,
    Cookie,
    Origin,
    DiscordToken,
    DiscordUser,
    WrongAccount,
    Limits,
    MissingKey,
    InvalidKey,
    ClaudeDenied,
    ClaudeBusy,
    ClaudeOffline,
    ClaudeResponse,
    Storage,
    Encryption,
    RequestClaimed,
}
impl Failure {
    pub fn message(self) -> &'static str {
        match self {
            Expired => "This link expired or was already used. Open a fresh link from Discord.",
            Cookie => "Missing browser session. Open the link in one browser with cookies enabled.",
            Origin => "The form came from a different origin. Open the setup link directly.",
            DiscordToken => "Discord sign-in failed during code exchange. Open a fresh link.",
            DiscordUser => "Could not read your Discord identity. Open a fresh link.",
            WrongAccount => "Sign in with the Discord account that requested the link.",
            Limits => "Enter $0.01–$50 per job and a monthly limit from that amount to $500.",
            MissingKey => "No saved key. Enter a workspace developer key.",
            InvalidKey => "Claude rejected this key. Paste a valid workspace developer key.",
            ClaudeDenied => {
                "Claude denied access to Managed Agents. Check the key’s workspace and permissions."
            }
            ClaudeBusy => "Claude is rate limiting requests. Wait a minute and retry.",
            ClaudeOffline => "Could not reach Claude. Retry shortly.",
            ClaudeResponse => "Claude returned an unexpected Managed Agents response.",
            Storage => "Samebot’s account database failed. Contact the bot owner.",
            Encryption => "Samebot could not secure the key. Contact the bot owner.",
            RequestClaimed => {
                "The original request expired or was already claimed. Check Discord before requesting it again."
            }
        }
    }
    fn report(self) -> StatusCode {
        log(40, "account setup failed", json!({"reason":self}));
        match self {
            Storage | Encryption => StatusCode::INTERNAL_SERVER_ERROR,
            ClaudeOffline | ClaudeResponse => StatusCode::BAD_GATEWAY,
            ClaudeBusy => StatusCode::TOO_MANY_REQUESTS,
            _ => StatusCode::BAD_REQUEST,
        }
    }
}
impl From<sqlx::Error> for Failure {
    fn from(_: sqlx::Error) -> Self {
        Storage
    }
}
impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        (self.report(), self.message()).into_response()
    }
}
fn cookie(test: bool) -> &'static str {
    if test { "coding" } else { "__Host-coding" }
}
fn browser(headers: &HeaderMap, test: bool) -> Result<&str, Failure> {
    let name = cookie(test);
    headers
        .get(header::COOKIE)
        .and_then(|h| h.to_str().ok())
        .and_then(|s| {
            s.split(';')
                .filter_map(|s| s.trim().split_once('='))
                .find(|(k, _)| *k == name)
        })
        .map(|(_, v)| v)
        .ok_or(Cookie)
}
#[derive(serde::Deserialize)]
struct Link {
    t: String,
}
async fn connect(State(w): State<Web>, Query(link): Query<Link>) -> Page {
    let (actor, request) = consume(&w.db, "invite", &link.t).await?;
    let session = token().map_err(|_| Encryption)?;
    let state = w
        .challenge(&actor, "oauth", &session, request.as_ref())
        .await?;
    let mut url = w.authorize.clone();
    url.query_pairs_mut()
        .append_pair("client_id", &w.app_id)
        .append_pair("response_type", "code")
        .append_pair("scope", "identify")
        .append_pair("redirect_uri", &format!("{}/callback", w.origin))
        .append_pair("state", &state);
    let secure = if w.test { "" } else { "; Secure" };
    Ok((
        [(
            header::SET_COOKIE,
            format!(
                "{}={session}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600{secure}",
                cookie(w.test)
            ),
        )],
        Redirect::to(url.as_str()),
    )
        .into_response())
}
#[derive(serde::Deserialize)]
struct Callback {
    state: String,
    code: String,
}
async fn discord_json<T: serde::de::DeserializeOwned>(
    req: reqwest::RequestBuilder,
    stage: Failure,
) -> Result<T, Failure> {
    req.send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|_| stage)?
        .json()
        .await
        .map_err(|_| stage)
}
async fn callback(State(w): State<Web>, headers: HeaderMap, Query(q): Query<Callback>) -> Page {
    let session = browser(&headers, w.test)?;
    let (actor, request) = consume(&w.db, "oauth", &format!("{session}.{}", q.state)).await?;
    #[derive(Deserialize)]
    struct Tokens {
        access_token: String,
    }
    let tokens: Tokens = discord_json(
        w.http
            .post(format!("{}/api/v10/oauth2/token", w.discord))
            .form(&[
                ("client_id", w.app_id.clone()),
                ("client_secret", w.secret.clone()),
                ("grant_type", "authorization_code".into()),
                ("code", q.code),
                ("redirect_uri", format!("{}/callback", w.origin)),
            ]),
        DiscordToken,
    )
    .await?;
    let user: wire::User = discord_json(
        w.http
            .get(format!("{}/api/v10/users/@me", w.discord))
            .bearer_auth(tokens.access_token),
        DiscordUser,
    )
    .await?;
    if user.id != actor {
        return Err(WrongAccount);
    }
    let csrf = w
        .challenge(&actor, "form", session, request.as_ref())
        .await?;
    account_page(&w, &actor, &user.username, &csrf, None, None).await
}
async fn account_page(
    w: &Web,
    actor: &str,
    name: &str,
    csrf: &str,
    failure: Option<Failure>,
    limits: Option<(i32, i32)>,
) -> Page {
    let account:Option<(i32,i32)> = sqlx::query!("select job_limit,monthly_limit from samebot.coding_accounts where actor=$1 and provider='claude'",actor).map(|r|(r.job_limit,r.monthly_limit)).fetch_optional(&w.db).await?;
    let (title, button, required, label, disconnect) = if account.is_some() {
        (
            "Claude settings",
            "Save changes",
            "",
            "Leave blank to keep your current key",
            r#"<button name="action" value="disconnect" formnovalidate>Disconnect</button><p>Submitted jobs may still run. Revoke old keys in Claude Console.</p>"#,
        )
    } else {
        (
            "Connect Claude",
            "Connect Claude",
            "required",
            "Workspace developer key",
            "",
        )
    };
    let (job, month) = limits.or(account).unwrap_or((500, 9000));
    let used = spent(&w.db, actor).await?;
    let name = name
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    let (status, alert) = match failure {
        Some(reason) => (
            reason.report(),
            format!(r#"<p role="alert">{}</p>"#, reason.message()),
        ),
        None => (StatusCode::OK, String::new()),
    };
    Ok((
        status,
        Html(
            include_str!("accounts.html")
                .replace("{{csrf}}", csrf)
                .replace("{{alert}}", &alert)
                .replace("{{disconnect}}", disconnect)
                .replace("{{title}}", title)
                .replace("{{button}}", button)
                .replace("{{required}}", required)
                .replace("{{label}}", label)
                .replace("{{job}}", &usd(job))
                .replace("{{month}}", &usd(month))
                .replace("{{used}}", &usd(used))
                .replace("{{name}}", &name),
        ),
    )
        .into_response())
}
async fn spent(db: &PgPool, actor: &str) -> Result<i64, sqlx::Error> {
    sqlx::query_file_scalar!("rust/spent.sql", actor)
        .fetch_one(db)
        .await
}
#[derive(serde::Deserialize)]
#[serde(rename_all = "lowercase")]
enum Action {
    Save,
    Disconnect,
}
#[derive(serde::Deserialize)]
struct Save {
    csrf: String,
    action: Action,
    key: String,
    job: String,
    month: String,
}
pub fn usd(amount: impl Into<i64>) -> String {
    let amount = amount.into();
    format!("{}.{:02}", amount / 100, amount % 100)
}
fn cents(value: &str) -> Result<i32> {
    let (whole, fraction) = value.split_once('.').unwrap_or((value, ""));
    ensure!(
        fraction.len() <= 2
            && !whole.is_empty()
            && whole
                .bytes()
                .chain(fraction.bytes())
                .all(|c| c.is_ascii_digit()),
        "expected USD amount"
    );
    Ok(format!("{whole}{fraction:0<2}").parse()?)
}
async fn verify_key(test: bool, key: &str) -> Result<(), Failure> {
    let client = crate::claude::Client::new(test, key).map_err(|_| InvalidKey)?;
    client
        .verify()
        .await
        .map_err(|e| match e.status().map(|s| s.as_u16()) {
            Some(401) => InvalidKey,
            Some(400 | 403) => ClaudeDenied,
            Some(429) => ClaudeBusy,
            None if e.is_connect() || e.is_timeout() => ClaudeOffline,
            _ => ClaudeResponse,
        })
}
async fn save(State(w): State<Web>, headers: HeaderMap, Form(f): Form<Save>) -> Page {
    if headers.get(header::ORIGIN).and_then(|h| h.to_str().ok()) != Some(&w.origin) {
        return Err(Origin);
    }
    let session = browser(&headers, w.test)?;
    let form = digest(&format!("{session}.{}", f.csrf));
    // Reject stale forms before contacting Claude. Claim exactly once with the database write.
    let (actor, linked): (String, bool) = sqlx::query!(
        r#"select t.actor, a.actor is not null as "linked!" from samebot.link_tickets t
         left join samebot.coding_accounts a on a.actor=t.actor and a.provider='claude'
         where digest=$1 and phase='form' and expires>now()"#,
        &form
    )
    .map(|r| (r.actor, r.linked))
    .fetch_optional(&w.db)
    .await?
    .ok_or(Expired)?;
    let key = f.key.trim();
    let limits = if matches!(f.action, Action::Disconnect) {
        None
    } else {
        let limits = cents(&f.job)
            .ok()
            .zip(cents(&f.month).ok())
            .filter(|&(job, month)| (1..=5000).contains(&job) && (job..=50000).contains(&month));
        if limits.is_none() {
            return account_page(&w, &actor, &actor, &f.csrf, Some(Limits), None).await;
        }
        if key.is_empty() && !linked {
            return account_page(&w, &actor, &actor, &f.csrf, Some(MissingKey), limits).await;
        }
        if !key.is_empty()
            && let Err(reason) = verify_key(w.test, key).await
        {
            return account_page(&w, &actor, &actor, &f.csrf, Some(reason), limits).await;
        }
        limits
    };
    let mut tx = w.db.begin().await?;
    let request:Option<Value> = sqlx::query_scalar!("delete from samebot.link_tickets where digest=$1 and phase='form' and expires>now() returning request",form).fetch_optional(&mut *tx).await?.ok_or(Expired)?;
    let Some((job, month)) = limits else {
        sqlx::query!(
            "delete from samebot.coding_accounts where actor=$1 and provider='claude'",
            &actor
        )
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        return Ok("Disconnected. Revoke the key in Claude Console. An already submitted session may still run.".into_response());
    };
    if key.is_empty() {
        sqlx::query!(
            "update samebot.coding_accounts set job_limit=$2,monthly_limit=$3
             where actor=$1 and provider='claude' returning actor",
            &actor,
            job,
            month
        )
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(MissingKey)?;
    } else {
        sqlx::query!(
            "insert into samebot.coding_accounts(actor,provider,credential,job_limit,monthly_limit)
             values($1,'claude',$2,$3,$4) on conflict(actor,provider) do update set
             credential=excluded.credential,version=excluded.version,
             job_limit=excluded.job_limit,monthly_limit=excluded.monthly_limit",
            &actor,
            seal(&actor, key).map_err(|_| Encryption)?,
            job,
            month
        )
        .execute(&mut *tx)
        .await?;
    }
    if let Some(request) = request {
        let request = funding::Proposal::deserialize(request).map_err(|_| RequestClaimed)?;
        // The worker posts a proposal only. The browser can never approve a run.
        // Multiple tabs may have started setup. Only one can save this request.
        sqlx::query!("delete from samebot.link_tickets where digest=$1 and actor=$2 and phase='request' returning actor",digest(&request.id),&actor).fetch_optional(&mut *tx).await?.ok_or(RequestClaimed)?;
        sqlx::query!(
            "insert into samebot.events(id,channel,kind,data) values ($1,$2,'CODING_LINKED',$3)",
            format!("linked-{}", request.id),
            request.channel.clone(),
            json!(funding::Linked {
                actor: actor.clone(),
                request
            })
        )
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        return Ok(
            "Saved. Return to Discord to review your request. Nothing runs until you approve."
                .into_response(),
        );
    }
    tx.commit().await?;
    Ok("Saved. Return to Discord and ask Samebot for a change. You'll confirm the cost before each run.".into_response())
}
pub async fn serve(db: PgPool, test: bool) -> Result<()> {
    cipher()?;
    let discord = if test {
        format!("{}/identity", required("FAKECORD_URL")?)
    } else {
        "https://discord.com".into()
    };
    let w = Web {
        db,
        test,
        origin: origin(test)?,
        http: reqwest::Client::builder()
            .timeout(Duration::from_secs(12))
            .redirect(reqwest::redirect::Policy::none())
            .build()?,
        app_id: required("DISCORD_APP_ID")?,
        secret: required("DISCORD_CLIENT_SECRET")?,
        authorize: reqwest::Url::parse(&format!("{discord}/oauth2/authorize"))?,
        discord,
    };
    let app = Router::new()
        .route("/connect", get(connect))
        .route("/callback", get(callback))
        .route("/account", axum::routing::post(save))
        .route("/health", get(|| async { "ok" }))
        .with_state(w)
        .layer(DefaultBodyLimit::max(4096))
        .layer(axum::middleware::map_response(private_headers));
    let host = if test { "127.0.0.1" } else { "0.0.0.0" };
    let listener = tokio::net::TcpListener::bind((host, required("PORT")?.parse::<u16>()?)).await?;
    axum::serve(listener, app).await?;
    Ok(())
}

async fn private_headers(mut response: Response) -> Response {
    for (k, v) in [
        ("cache-control", "no-store"),
        ("referrer-policy", "strict-origin"),
        (
            "content-security-policy",
            "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        ),
        ("x-content-type-options", "nosniff"),
    ] {
        response.headers_mut().insert(k, v.parse().unwrap());
    }
    response
}

#[test]
fn dollars_to_exact_cents() {
    for amount in [1, 10, 99, 100, 101, 50000] {
        assert_eq!(cents(&usd(amount)).unwrap(), amount);
    }
    assert_eq!(cents("5").unwrap(), 500);
    assert_eq!(cents("5.1").unwrap(), 510);
    for bad in ["-1", "0.001", "3e3", "5.2.3", "NaN", "99999999999999"] {
        assert!(cents(bad).is_err());
    }
}
