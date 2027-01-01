//! GitHub App browser and device authorization. Tokens stay off the wire to
//! MythOS clients. Optional persistence uses the engineering host's OS vault.
mod registration;
mod store;
pub(crate) mod web;
use super::*;
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Command {
    Login,
    Poll,
    Status,
    Logout,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Flow {
    Device,
    Browser,
}

#[derive(Clone)]
struct Pending {
    slot: Option<String>,
    client_id: String,
    code: String,
    user_code: String,
    next: Instant,
    interval: u64,
}

#[derive(Clone)]
pub(super) struct Client {
    pub login: String,
    token: String,
    avatar: Option<u64>,
    official: bool,
    slot: Option<String>,
}

#[derive(Clone)]
enum Session {
    Pending(Pending),
    Web(web::PendingWeb),
    SignedIn(Client),
}

type Sessions = HashMap<String, (Instant, Session)>;
static SESSIONS: LazyLock<Mutex<Sessions>> = LazyLock::new(Mutex::default);

fn get(key: &str) -> Option<(Instant, Session)> {
    let mut map = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    map.retain(|_, (expires, _)| *expires > Instant::now());
    map.get(key).cloned()
}

pub(super) fn client(key: &str) -> Result<Client> {
    match get(key) {
        Some((_, Session::SignedIn(c))) => Ok(c),
        _ => bail!("Sign in to GitHub with this MythOS session first"),
    }
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .user_agent("MythOS-IDE")
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(20)))
        .http_status_as_error(false)
        .build()
        .into()
}

fn response(reply: Result<ureq::http::Response<ureq::Body>, ureq::Error>) -> Result<Value> {
    let mut response =
        reply.map_err(|_| anyhow::anyhow!("GitHub unavailable. Check connectivity and TLS"))?;
    let status = response.status().as_u16();
    ensure!(
        (200..300).contains(&status),
        "GitHub HTTP {status}. Check authorization, repository and organization policies"
    );
    let bytes = response
        .body_mut()
        .with_config()
        .limit(2 * 1024 * 1024)
        .read_to_vec()
        .map_err(|_| anyhow::anyhow!("GitHub response too large or unreadable"))?;
    serde_json::from_slice(&bytes).context("Invalid GitHub response")
}

fn device(endpoint: &str, form: &[(&str, &str)]) -> Result<Value> {
    response(
        agent()
            .post(format!("https://github.com/login/{endpoint}"))
            .header("Accept", "application/json")
            .send_form(form.iter().copied()),
    )
}

fn field<'a>(data: &'a Value, name: &str) -> Result<&'a str> {
    data[name]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() < 1024)
        .context("Unexpected GitHub response")
}

fn report(session: Option<(Instant, Session)>) -> Value {
    match session {
        Some((expires, Session::Web(p))) => json!({"state":"pending","flow":"browser",
            "authorization_uri":p.url,"interval":2,
            "expires_in":expires.saturating_duration_since(Instant::now()).as_secs()}),
        Some((expires, Session::Pending(p))) => {
            json!({"state":"pending","flow":"device","user_code":p.user_code,
            "verification_uri":"https://github.com/login/device","interval":p.interval,
            "expires_in":expires.saturating_duration_since(Instant::now()).as_secs()})
        }
        Some((expires, Session::SignedIn(c))) => {
            json!({"state":"signed_in","login":c.login,"avatar":c.avatar,"installation_uri":c.official.then_some(crate::auth::GITHUB_INSTALL_URL),"remembered":c.slot.is_some(),"expires_in":expires.saturating_duration_since(Instant::now()).as_secs()})
        }
        None => {
            json!({"state":"signed_out","configured":registration::configured().is_some(),
            "default_app":"firmansyahco-mythos","browser":web::configured()})
        }
    }
}

fn complete(
    p: &mut Pending,
    data: &Value,
    identify: impl FnOnce(&Client) -> Result<Value>,
) -> Result<Option<(Client, Duration)>> {
    if let Some(error) = data["error"].as_str() {
        match error {
            "authorization_pending" => return Ok(None),
            "slow_down" => {
                p.interval = (p.interval + 5).min(900);
                return Ok(None);
            }
            "expired_token" => bail!("GitHub device authorization expired. Sign in again"),
            "access_denied" => bail!("GitHub authorization declined"),
            _ => bail!(
                "GitHub authorization failed. Check the GitHub App client ID and device flow settings"
            ),
        }
    }
    Ok(Some(identify_user(&p.client_id, data, identify)?))
}

fn identify_user(
    app: &str,
    data: &Value,
    identify: impl FnOnce(&Client) -> Result<Value>,
) -> Result<(Client, Duration)> {
    let token = field(data, "access_token")?.to_owned();
    let lifetime = Duration::from_secs(data["expires_in"].as_u64().unwrap_or(28800).min(28800));
    let mut client = Client {
        login: String::new(),
        token,
        avatar: None,
        official: app == registration::MYTHOS_CLIENT_ID,
        slot: None,
    };
    ensure!(!lifetime.is_zero(), "GitHub login expired");
    let profile = identify(&client)?;
    client.login = field(&profile, "login")?.to_owned();
    client.avatar = profile["id"].as_u64();
    Ok((client, lifetime))
}

fn remember(
    mut client: Client,
    id: &str,
    slot: Option<String>,
    lifetime: Duration,
) -> Result<Session> {
    if let Some(name) = slot.as_deref() {
        store::save(name, id, &client.token, lifetime)?;
        client.slot = slot;
    }
    Ok(Session::SignedIn(client))
}

fn remove(key: &str) -> Option<Session> {
    SESSIONS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(key)
        .map(|(_, s)| s)
}

pub(super) fn auth(
    key: &str,
    command: Command,
    id: Option<&str>,
    flow: Option<Flow>,
    slot: Option<String>,
) -> Result<Value> {
    let now = Instant::now();
    let state = match command {
        Command::Logout => {
            let previous = remove(key);
            let saved = if let Some(Session::SignedIn(client)) = previous {
                client.slot
            } else {
                None
            };
            if let Some(name) = saved.or(slot) {
                store::clear(&name)?;
            }
            return Ok(report(None));
        }
        Command::Status => return Ok(report(get(key))),
        Command::Login => {
            ensure!(
                !matches!(get(key), Some((_, Session::SignedIn(_)))),
                "Sign out of GitHub before switching accounts"
            );
            let client_id = registration::resolve(id)?;
            if let Some(name) = slot.as_deref() {
                if let Some((token, ttl)) = store::load(name, &client_id)? {
                    let data = json!({"access_token":token,"expires_in":ttl.as_secs()});
                    let (mut client, ttl) =
                        identify_user(&client_id, &data, |c| c.api("user", None)).context(
                            "Saved login unavailable. Check connectivity or forget the login",
                        )?;
                    client.slot = slot;
                    return put(key, (now + ttl, Session::SignedIn(client)));
                }
            }
            if matches!(flow, Some(Flow::Browser)) || (flow.is_none() && web::configured()) {
                let pending = web::start(client_id, slot)?;
                return put(key, (now + Duration::from_secs(600), Session::Web(pending)));
            }
            let data = device("device/code", &[("client_id", &client_id)])?;
            ensure!(
                data["verification_uri"] == "https://github.com/login/device",
                "Check the GitHub App client ID and enable device flow"
            );
            let interval = data["interval"].as_u64().unwrap_or(5).clamp(5, 900);
            let expires = now
                + Duration::from_secs(
                    data["expires_in"]
                        .as_u64()
                        .context("Missing expiration")?
                        .min(900),
                );
            (
                expires,
                Session::Pending(Pending {
                    slot,
                    client_id,
                    interval,
                    next: now + Duration::from_secs(interval),
                    code: field(&data, "device_code")?.into(),
                    user_code: field(&data, "user_code")?.into(),
                }),
            )
        }
        Command::Poll => {
            let (expires, mut p) = match get(key) {
                Some((_, Session::Web(p))) => {
                    // Read-only polls cannot overwrite a concurrently delivered callback.
                    let result = p.exchange();
                    if matches!(result, Ok(None)) {
                        return Ok(report(get(key)));
                    }
                    remove(key);
                    let data = result?.context("Missing GitHub callback")?;
                    let (client, ttl) =
                        identify_user(&p.client_id, &data, |c| c.api("user", None))?;
                    return put(
                        key,
                        (now + ttl, remember(client, &p.client_id, p.slot, ttl)?),
                    );
                }
                Some((expires, Session::Pending(p))) => (expires, p),
                state => return Ok(report(state)),
            };
            if p.next > now {
                return Ok(report(get(key)));
            }
            let data = device(
                "oauth/access_token",
                &[
                    ("client_id", &p.client_id),
                    ("device_code", &p.code),
                    ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
                ],
            )?;
            match complete(&mut p, &data, |c| c.api("user", None)) {
                Ok(Some((client, ttl))) => {
                    remove(key);
                    (now + ttl, remember(client, &p.client_id, p.slot, ttl)?)
                }
                Ok(None) => {
                    p.next = Instant::now() + Duration::from_secs(p.interval);
                    (expires, Session::Pending(p))
                }
                Err(e) => {
                    remove(key);
                    return Err(e);
                }
            }
        }
    };
    put(key, state)
}

fn put(key: &str, state: (Instant, Session)) -> Result<Value> {
    let now = Instant::now();
    ensure!(state.0 > now, "GitHub login expired");
    let mut sessions = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    sessions.retain(|_, (expires, _)| *expires > now);
    ensure!(
        sessions.len() < 64 || sessions.contains_key(key),
        "Too many GitHub sessions"
    );
    sessions.insert(key.into(), state.clone());
    Ok(report(Some(state)))
}

impl Client {
    pub fn api(&self, path: &str, body: Option<Value>) -> Result<Value> {
        let url = format!("https://api.github.com/{path}");
        let bearer = format!("Bearer {}", self.token);
        let agent = agent();
        response(if let Some(data) = body {
            agent
                .post(&url)
                .header("Authorization", &bearer)
                .header("Accept", "application/vnd.github+json")
                .send_json(data)
        } else {
            agent
                .get(&url)
                .header("Authorization", &bearer)
                .header("Accept", "application/vnd.github+json")
                .call()
        })
    }

    pub fn repositories(&self, page: u16) -> Result<Value> {
        ensure!(page > 0, "Page numbers start at one");
        let data = self.api(
            &format!("user/repos?per_page=30&sort=updated&page={page}"),
            None,
        )?;
        let items = data.as_array().context("Invalid GitHub repository list")?;
        let repositories: Vec<_> = items.iter()
        .filter(|r| matches!(r["visibility"].as_str(), Some("private" | "public")))
        .map(|r| json!({
            "repository":r["full_name"], "branch":r["default_branch"], "visibility":r["visibility"]
        })).collect();
        Ok(json!({"repositories":repositories,"page":page,"more":items.len()==30}))
    }

    pub fn git(&self, git: &Git, args: &[&str]) -> Result<Vec<u8>> {
        let credential = STANDARD.encode(format!("x-access-token:{}", self.token));
        git.network(args, &format!("Authorization: Basic {credential}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn device_flow_obeys_slowdown_and_keeps_credentials_out_of_responses() {
        let mut pending = Pending {
            slot: None,
            client_id: "test".into(),
            code: "secret-code".into(),
            user_code: "user-code".into(),
            next: Instant::now(),
            interval: 5,
        };
        assert!(complete(
            &mut pending,
            &json!({"error":"slow_down"}),
            |_| unreachable!()
        )
        .unwrap()
        .is_none());
        assert_eq!(pending.interval, 10);
        assert!(complete(
            &mut pending,
            &json!({"error":"authorization_pending"}),
            |_| unreachable!()
        )
        .unwrap()
        .is_none());
        assert!(complete(
            &mut pending,
            &json!({"error":"access_denied"}),
            |_| unreachable!()
        )
        .is_err());
        let (c, ttl) = complete(
            &mut pending,
            &json!({"access_token":"private-test-token", "expires_in":99999}),
            |client| {
                assert_eq!(client.token, "private-test-token");
                Ok(json!({"login":"dev"}))
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(ttl, Duration::from_secs(28800));
        assert_eq!(c.login, "dev");
        assert!(!c.official);
        let (official, _) = identify_user(
            registration::MYTHOS_CLIENT_ID,
            &json!({"access_token":"sample"}),
            |_| Ok(json!({"login":"dev"})),
        )
        .unwrap();
        let status = report(Some((Instant::now() + ttl, Session::SignedIn(official))));
        assert_eq!(status["installation_uri"], crate::auth::GITHUB_INSTALL_URL);
        let expires = Instant::now() + Duration::from_secs(100);
        assert!(!report(Some((expires, Session::Pending(pending))))
            .to_string()
            .contains("secret-code"));

        SESSIONS
            .lock()
            .unwrap()
            .insert("a".into(), (expires, Session::SignedIn(c)));
        assert!(client("b").is_err());
        assert!(!auth("a", Command::Status, None, None, None)
            .unwrap()
            .to_string()
            .contains("private-test-token"));
        assert!(auth("a", Command::Logout, None, None, None).is_ok() && client("a").is_err());
    }
}
