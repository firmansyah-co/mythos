//! Explicit opt-in only. The host's operating-system credential store is the
//! only persistent copy. Never use a file or Git credential helper as fallback.
use super::*;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Serialize, Deserialize)]
struct Saved {
    app: String,
    token: String,
    until: u64,
}

fn now() -> Result<u64> {
    Ok(SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs())
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
fn entry(slot: &str) -> Result<keyring::Entry> {
    keyring::Entry::new("com.firmansyah.mythos.github", slot)
        .map_err(|_| anyhow::anyhow!("The host credential store is unavailable"))
}

pub(super) fn save(slot: &str, app: &str, token: &str, ttl: Duration) -> Result<()> {
    let record = Saved {
        app: app.into(),
        token: token.into(),
        until: now()? + ttl.as_secs(),
    };
    write(slot, &serde_json::to_string(&record)?)
}

pub(super) fn load(slot: &str, app: &str) -> Result<Option<(String, Duration)>> {
    let Some(data) = read(slot)? else {
        return Ok(None);
    };
    let credential = decode(&data, app, now()?)?;
    if credential.is_none() {
        clear(slot)?;
    }
    Ok(credential)
}

fn decode(data: &str, app: &str, now: u64) -> Result<Option<(String, Duration)>> {
    let saved: Saved = serde_json::from_str(data)
        .map_err(|_| anyhow::anyhow!("Unreadable GitHub credential. Forget this login first"))?;
    let left = saved.until.saturating_sub(now);
    if left == 0 || left > 28800 {
        return Ok(None);
    }
    ensure!(
        saved.app == app,
        "A different GitHub App was remembered. Forget that login first"
    );
    Ok(Some((saved.token, Duration::from_secs(left))))
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
fn read(slot: &str) -> Result<Option<String>> {
    match entry(slot)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => bail!("Unlock the host credential store or sign in without remembering"),
    }
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
fn write(slot: &str, data: &str) -> Result<()> {
    entry(slot)?.set_password(data).map_err(|_| {
        anyhow::anyhow!("Could not remember GitHub login in the host credential store")
    })
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
pub(super) fn clear(slot: &str) -> Result<()> {
    match entry(slot)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => bail!("Unlock the host credential store to forget the GitHub login"),
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn write(_: &str, _: &str) -> Result<()> {
    bail!("No supported OS credential store")
}
#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn read(_: &str) -> Result<Option<String>> {
    bail!("No supported OS credential store")
}
#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
pub(super) fn clear(_: &str) -> Result<()> {
    bail!("No supported OS credential store")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remembered_login_is_bounded_and_scoped_to_the_app() {
        let record = r#"{"app":"mythos","token":"sample","until":30000}"#;
        assert_eq!(
            decode(record, "mythos", 29990).unwrap(),
            Some(("sample".into(), Duration::from_secs(10)))
        );
        assert!(decode(record, "other", 29990).is_err());
        assert!(decode(record, "mythos", 30000).unwrap().is_none());
        assert!(decode(record, "mythos", 0).unwrap().is_none());
        assert!(decode("corrupt", "mythos", 29990).is_err());
    }
}
