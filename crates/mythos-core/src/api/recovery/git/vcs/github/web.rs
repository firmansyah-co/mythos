//! Browser OAuth for an engineering host with a registered callback and a
//! server-side secret. The browser can deliver only a one-time code. Only
//! the original signed-in MythOS session can redeem it via auth poll.
use super::*;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rand::{rngs::OsRng, RngCore};
use sha2::{Digest, Sha256};
use url::Url;

const CALLBACK: &str = "/api/v1/vcs/github/callback";

#[derive(Clone)]
pub(super) struct PendingWeb {
    pub client_id: String,
    pub url: String,
    pub slot: Option<String>,
    state: String,
    verifier: String,
    callback: String,
    received: Option<Option<String>>,
}

fn random() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn callback_url(value: &str) -> Result<Url> {
    let url = Url::parse(value).context("Invalid GitHub callback URL")?;
    let local = matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"));
    ensure!(
        (url.scheme() == "https" || (url.scheme() == "http" && local))
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && url.path() == CALLBACK,
        "Use a registered HTTPS or loopback GitHub callback ending in /api/v1/vcs/github/callback"
    );
    Ok(url)
}

pub(super) fn configured() -> bool {
    std::env::var_os("MYTHOS_GITHUB_CALLBACK_URL").is_some()
        && std::env::var_os("MYTHOS_GITHUB_CLIENT_SECRET_FILE").is_some()
        && registration::configured().is_some()
}

fn config(id: &str) -> Result<(Url, String)> {
    let err =
        "Browser OAuth requires the GitHub App client ID, callback and secret file on the host";
    ensure!(
        configured() && registration::configured().as_deref().map(str::trim) == Some(id),
        err
    );
    let url = callback_url(&std::env::var("MYTHOS_GITHUB_CALLBACK_URL").context(err)?)?;
    let path = std::env::var_os("MYTHOS_GITHUB_CLIENT_SECRET_FILE").context(err)?;
    let meta = fs::symlink_metadata(&path).context("Cannot read GitHub client secret file")?;
    ensure!(
        meta.is_file() && meta.len() < 1024,
        "Invalid GitHub client secret file"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        ensure!(
            meta.permissions().mode() & 0o077 == 0,
            "Restrict GitHub client secret file permissions to its owner"
        );
    }
    let secret = fs::read_to_string(path).context("Cannot read GitHub client secret file")?;
    ensure!(!secret.trim().is_empty(), "Empty GitHub client secret file");
    Ok((url, secret.trim().into()))
}

pub(super) fn start(id: String, slot: Option<String>) -> Result<PendingWeb> {
    let (callback, _) = config(&id)?;
    Ok(PendingWeb::new(id, callback, slot))
}

impl PendingWeb {
    fn new(client_id: String, callback: Url, slot: Option<String>) -> Self {
        let state = random();
        let verifier = random();
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let mut url = Url::parse("https://github.com/login/oauth/authorize").unwrap();
        url.query_pairs_mut()
            .append_pair("client_id", &client_id)
            .append_pair("redirect_uri", callback.as_str())
            .append_pair("state", &state)
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256");
        Self {
            client_id,
            state,
            verifier,
            callback: callback.into(),
            url: url.into(),
            slot,
            received: None,
        }
    }

    pub(super) fn exchange(&self) -> Result<Option<Value>> {
        let Some(answer) = &self.received else {
            return Ok(None);
        };
        let code = answer.as_deref().context("GitHub authorization declined")?;
        let (callback, secret) = config(&self.client_id)?;
        ensure!(
            callback.as_str() == self.callback,
            "GitHub callback changed. Sign in again"
        );
        let data = device(
            "oauth/access_token",
            &[
                ("client_id", &self.client_id),
                ("client_secret", &secret),
                ("code", code),
                ("redirect_uri", &self.callback),
                ("code_verifier", &self.verifier),
            ],
        )?;
        ensure!(
            data.get("error").is_none(),
            "GitHub rejected the login. Review the host configuration and try again"
        );
        Ok(Some(data))
    }
}

#[derive(Deserialize)]
pub(crate) struct Callback {
    state: String,
    code: Option<String>,
    error: Option<String>,
}

fn accept(sessions: &mut Sessions, callback: Callback) -> bool {
    if callback.state.len() != 43 {
        return false;
    }
    let answer = match (callback.code, callback.error) {
        (Some(code), None)
            if !code.is_empty()
                && code.len() <= 512
                && code
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)) =>
        {
            Some(code)
        }
        (None, Some(_)) => None,
        _ => return false,
    };
    for (deadline, session) in sessions.values_mut() {
        if let Session::Web(p) = session {
            if *deadline > Instant::now() && p.state == callback.state && p.received.is_none() {
                p.received = Some(answer);
                return true;
            }
        }
    }
    false
}

pub(crate) async fn callback(
    axum::extract::Query(input): axum::extract::Query<Callback>,
) -> Response {
    use axum::{http::StatusCode, response::IntoResponse};
    let ok = accept(
        &mut SESSIONS.lock().unwrap_or_else(|e| e.into_inner()),
        input,
    );
    let (status, message) = if ok {
        (
            StatusCode::OK,
            "GitHub responded. Return to MythOS to finish signing in. You can close this tab.",
        )
    } else {
        (
            StatusCode::BAD_REQUEST,
            "Invalid or expired sign-in. Start a new request in MythOS.",
        )
    };
    (
        status,
        [
            (header::CACHE_CONTROL, "no-store"),
            (header::REFERRER_POLICY, "no-referrer"),
            (
                header::CONTENT_SECURITY_POLICY,
                "default-src 'none'; frame-ancestors 'none'",
            ),
        ],
        message,
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_challenge_is_private_and_callback_is_single_use() {
        let url = callback_url("http://127.0.0.1:9090/api/v1/vcs/github/callback").unwrap();
        let p = PendingWeb::new("public-client".into(), url, None);
        let parsed = Url::parse(&p.url).unwrap();
        let params: HashMap<_, _> = parsed.query_pairs().collect();
        assert_eq!(params["code_challenge_method"], "S256");
        assert_eq!(
            params["code_challenge"],
            URL_SAFE_NO_PAD.encode(Sha256::digest(p.verifier.as_bytes()))
        );
        assert!(!p.url.contains(&p.verifier));
        let reply = |state: String| Callback {
            state,
            code: Some("temporary".into()),
            error: None,
        };
        let mut sessions =
            HashMap::from([("session".into(), (Instant::now(), Session::Web(p.clone())))]);
        assert!(!accept(&mut sessions, reply(p.state.clone())));
        sessions.get_mut("session").unwrap().0 = Instant::now() + Duration::from_secs(60);
        assert!(!accept(&mut sessions, reply(random())));
        assert!(accept(&mut sessions, reply(p.state.clone())));
        assert!(!accept(&mut sessions, reply(p.state)));
        let report = report(sessions.remove("session")).to_string();
        assert!(!report.contains("temporary") && !report.contains(&p.verifier));
    }

    #[test]
    fn callback_requires_an_exact_registered_path_and_secure_origin() {
        for u in [
            "http://example.com/api/v1/vcs/github/callback",
            "https://user@host/api/v1/vcs/github/callback",
            "http://127.0.0.1/elsewhere",
            "https://host/api/v1/vcs/github/callback?a=b",
        ] {
            assert!(callback_url(u).is_err());
        }
    }
}
