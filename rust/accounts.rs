//! The gateway issues one-time invitations. Only the separate HTTPS service handles credentials.
use super::*;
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
use sqlx::Row;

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
) -> Result<()> {
    sqlx::query("insert into samebot.link_tickets(digest,actor,phase,request) values($1,$2,$3,$4)")
        .bind(digest(secret))
        .bind(actor)
        .bind(phase)
        .bind(request)
        .execute(db)
        .await?;
    Ok(())
}
async fn consume(db: &PgPool, phase: &str, secret: &str) -> Result<(String, Option<Value>)> {
    Ok(sqlx::query_as("delete from samebot.link_tickets where digest=$1 and phase=$2 and expires>now() returning actor,request").bind(digest(secret)).bind(phase).fetch_one(db).await?)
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
    pub async fn connect_for(&self, ch: &str, actor: &str, request: Value) -> Result<Value> {
        let id = s(&request, "id");
        ticket(&self.db, actor, "request", id, Some(&request)).await?;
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
        sqlx::query("delete from samebot.link_tickets where expires<=now()")
            .execute(&self.db)
            .await?;
        let secret = token()?;
        let request = if let Some(id) = request_id {
            let draft = sqlx::query_scalar::<_, Value>(
                "select request from samebot.link_tickets where digest=$1 and actor=$2
                 and phase='request' and request->>'channel'=$3 and expires>now()",
            )
            .bind(digest(id))
            .bind(actor)
            .bind(ch)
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
}
type Page = std::result::Result<Response, Failure>;
struct Failure(&'static str);
const EXPIRED: Failure =
    Failure("This link expired or was already used. Open a fresh setup link from Discord.");
impl<E: Into<anyhow::Error>> From<E> for Failure {
    fn from(error: E) -> Self {
        let error = error.into();
        if matches!(
            error.downcast_ref::<sqlx::Error>(),
            Some(sqlx::Error::RowNotFound)
        ) {
            return EXPIRED;
        }
        if error.is::<reqwest::Error>() {
            return Failure("Discord sign-in failed. Open a fresh setup link and sign in again.");
        }
        Failure("Samebot could not complete account setup. Please tell the bot owner.")
    }
}
impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        // Static messages only. Transport errors can include OAuth codes or credentials.
        log(40, "account setup failed", json!({"reason":self.0}));
        (StatusCode::BAD_REQUEST, self.0).into_response()
    }
}
fn cookie(test: bool) -> &'static str {
    if test { "coding" } else { "__Host-coding" }
}
fn browser(headers: &HeaderMap, test: bool) -> Result<&str> {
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
        .context("cookie")
}
#[derive(serde::Deserialize)]
struct Link {
    t: String,
}
async fn connect(State(w): State<Web>, Query(link): Query<Link>) -> Page {
    let (actor, request) = consume(&w.db, "invite", &link.t).await?;
    let state = token()?;
    let session = token()?;
    ticket(
        &w.db,
        &actor,
        "oauth",
        &format!("{session}.{state}"),
        request.as_ref(),
    )
    .await?;
    let mut url = reqwest::Url::parse(&format!("{}/oauth2/authorize", w.discord))?;
    url.query_pairs_mut()
        .append_pair("client_id", &required("DISCORD_APP_ID")?)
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
async fn callback(State(w): State<Web>, headers: HeaderMap, Query(q): Query<Callback>) -> Page {
    let session = browser(&headers, w.test).map_err(|_| EXPIRED)?;
    let (actor, request) = consume(&w.db, "oauth", &format!("{session}.{}", q.state)).await?;
    let tokens: Value = w
        .http
        .post(format!("{}/api/v10/oauth2/token", w.discord))
        .form(&[
            ("client_id", required("DISCORD_APP_ID")?),
            ("client_secret", required("DISCORD_CLIENT_SECRET")?),
            ("grant_type", "authorization_code".into()),
            ("code", q.code),
            ("redirect_uri", format!("{}/callback", w.origin)),
        ])
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let user: Value = w
        .http
        .get(format!("{}/api/v10/users/@me", w.discord))
        .bearer_auth(tokens["access_token"].as_str().context("token")?)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    if s(&user, "id") != actor || !actor.bytes().all(|b| b.is_ascii_digit()) {
        return Err(Failure(
            "Sign in with the Discord account that requested the link. Open a fresh link to retry.",
        ));
    }
    let csrf = token()?;
    ticket(
        &w.db,
        &actor,
        "form",
        &format!("{session}.{csrf}"),
        request.as_ref(),
    )
    .await?;
    account_page(&w, &actor, s(&user, "username"), &csrf, None, None).await
}
async fn account_page(
    w: &Web,
    actor: &str,
    name: &str,
    csrf: &str,
    failure: Option<Failure>,
    limits: Option<(i32, i32)>,
) -> Page {
    let account = sqlx::query(
        "select job_limit,monthly_limit from samebot.coding_accounts where actor=$1 and provider='claude'",
    ).bind(actor).fetch_optional(&w.db).await?;
    let linked = account.is_some();
    let disconnect = if linked {
        r#"<button name="action" value="disconnect" formnovalidate>Disconnect</button><p>Submitted jobs may still run. Revoke old keys in Claude Console.</p>"#
    } else {
        ""
    };
    let (job, month, label) = account
        .map(|r| {
            (
                r.get::<i32, _>(0),
                r.get::<i32, _>(1),
                "Leave blank to keep your current key",
            )
        })
        .unwrap_or((500, 9000, "Workspace developer key"));
    let used = spent(&w.db, actor).await?;
    let name = name
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    let (status, alert) = match failure {
        Some(reason) => {
            log(40, "account setup failed", json!({"reason":reason.0}));
            (
                StatusCode::BAD_REQUEST,
                format!(r#"<p role="alert">{}</p>"#, reason.0),
            )
        }
        None => (StatusCode::OK, String::new()),
    };
    let (job, month) = limits.unwrap_or((job, month));
    Ok((
        status,
        Html(
            include_str!("accounts.html")
                .replace("{{csrf}}", csrf)
                .replace("{{alert}}", &alert)
                .replace("{{disconnect}}", disconnect)
                .replace(
                    "{{title}}",
                    if linked {
                        "Claude settings"
                    } else {
                        "Connect Claude"
                    },
                )
                .replace(
                    "{{button}}",
                    if linked {
                        "Save changes"
                    } else {
                        "Connect Claude"
                    },
                )
                .replace("{{required}}", if linked { "" } else { "required" })
                .replace("{{label}}", label)
                .replace("{{job}}", &usd(job))
                .replace("{{month}}", &usd(month))
                .replace("{{used}}", &usd(used))
                .replace("{{name}}", &name),
        ),
    )
        .into_response())
}
pub const SPENT: &str = "select coalesce(sum(coalesce(cost,cap)),0)::bigint from samebot.coding_runs where actor=$1 and provider='claude' and approved>=date_trunc('month',now() at time zone 'UTC') at time zone 'UTC'";
async fn spent(db: &PgPool, actor: &str) -> Result<i64> {
    Ok(sqlx::query_scalar(SPENT).bind(actor).fetch_one(db).await?)
}
#[derive(serde::Deserialize)]
struct Save {
    csrf: String,
    action: String,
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
    let invalid = Failure("Enter a workspace developer API key from Claude Console.");
    if !key.starts_with("sk-ant-")
        || key.starts_with("sk-ant-oat")
        || key.starts_with("sk-ant-admin")
    {
        return Err(invalid);
    }
    let client = crate::claude::Client::new(test, key).map_err(|_| invalid)?;
    client.verify().await.map_err(|error| {
        let status = error.downcast_ref::<reqwest::Error>().and_then(|e|e.status()).map(|s|s.as_u16());
        match status {
            Some(401) => Failure("Claude rejected this key. Paste a valid workspace developer key."),
            Some(400|403|404) => Failure("Claude could not list Managed Agents. Check workspace scope and developer permissions, then retry."),
            Some(429) => Failure("Claude is rate limiting requests. Wait a minute, then retry."),
            _ => Failure("Could not verify Managed Agents access with Claude. Retry shortly."),
        }
    })
}
async fn save(State(w): State<Web>, headers: HeaderMap, Form(f): Form<Save>) -> Page {
    if headers.get(header::ORIGIN).and_then(|h| h.to_str().ok()) != Some(&w.origin) {
        return Err(Failure(
            "Open the setup link directly in your browser and allow cookies.",
        ));
    }
    let session = browser(&headers, w.test).map_err(|_| EXPIRED)?;
    let form = digest(&format!("{session}.{}", f.csrf));
    // Reject stale forms before contacting Claude. Claim exactly once with the database write.
    let actor: String = sqlx::query_scalar(
        "select actor from samebot.link_tickets where digest=$1 and phase='form' and expires>now()",
    )
    .bind(&form)
    .fetch_one(&w.db)
    .await?;
    let key = f.key.trim();
    let limits = if f.action == "disconnect" {
        None
    } else {
        let limits = cents(&f.job)
            .ok()
            .zip(cents(&f.month).ok())
            .filter(|&(job, month)| {
                f.action == "save" && (1..=5000).contains(&job) && (job..=50000).contains(&month)
            });
        if limits.is_none() {
            return account_page(&w,&actor,&actor,&f.csrf,Some(Failure("Enter $0.01–$50 per job and a monthly limit from that amount to $500. Re-enter your key if needed.")),None).await;
        }
        if !key.is_empty()
            && let Err(reason) = verify_key(w.test, key).await
        {
            return account_page(&w, &actor, &actor, &f.csrf, Some(reason), limits).await;
        }
        limits
    };
    let mut tx = w.db.begin().await?;
    let (actor,request): (String,Option<Value>) = sqlx::query_as("delete from samebot.link_tickets where digest=$1 and phase='form' and expires>now() returning actor,request")
        .bind(form).fetch_one(&mut *tx).await?;
    let Some((job, month)) = limits else {
        sqlx::query("delete from samebot.coding_accounts where actor=$1 and provider='claude'")
            .bind(&actor)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        return Ok("Disconnected. Revoke the key in Claude Console. An already submitted session may still run.".into_response());
    };
    if key.is_empty() {
        sqlx::query(
            "update samebot.coding_accounts set job_limit=$2,monthly_limit=$3
             where actor=$1 and provider='claude' returning actor",
        )
        .bind(&actor)
        .bind(job)
        .bind(month)
        .fetch_one(&mut *tx)
        .await?;
    } else {
        sqlx::query(
            "insert into samebot.coding_accounts(actor,provider,credential,job_limit,monthly_limit)
             values($1,'claude',$2,$3,$4) on conflict(actor,provider) do update set
             credential=excluded.credential,version=excluded.version,
             job_limit=excluded.job_limit,monthly_limit=excluded.monthly_limit",
        )
        .bind(&actor)
        .bind(seal(&actor, key)?)
        .bind(job)
        .bind(month)
        .execute(&mut *tx)
        .await?;
    }
    if let Some(request) = request {
        // The worker posts a proposal only. The browser can never approve a run.
        // Multiple tabs may have started setup. Only one can save this request.
        sqlx::query("delete from samebot.link_tickets where digest=$1 and actor=$2 and phase='request' returning actor")
            .bind(digest(s(&request,"id"))).bind(&actor).fetch_one(&mut *tx).await?;
        sqlx::query(
            "insert into samebot.events(id,channel,kind,data) values ($1,$2,'CODING_LINKED',$3)",
        )
        .bind(format!("linked-{}", s(&request, "id")))
        .bind(s(&request, "channel"))
        .bind(json!({"actor":actor,"request":request}))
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
    required("DISCORD_CLIENT_SECRET")?;
    required("DISCORD_APP_ID")?;
    let w = Web {
        db,
        test,
        origin: origin(test)?,
        http: reqwest::Client::builder()
            .timeout(Duration::from_secs(12))
            .redirect(reqwest::redirect::Policy::none())
            .build()?,
        discord: if test {
            format!("{}/identity", required("FAKECORD_URL")?)
        } else {
            "https://discord.com".into()
        },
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
