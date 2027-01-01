//! Pin the public client ID of github.com/apps/firmansyahco-mythos.
//! App slugs may be reused. Authentication does not require a discovery call.
use super::*;

pub(super) const MYTHOS_CLIENT_ID: &str = "Iv23liDiOhemK6z59vkr";

fn validate(value: &str) -> Result<String> {
    let id = value.trim();
    ensure!(
        (8..=128).contains(&id.len())
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)),
        "Invalid public GitHub App client ID"
    );
    local::check_text(id)?;
    Ok(id.into())
}

pub(super) fn configured() -> Option<String> {
    std::env::var("MYTHOS_GITHUB_CLIENT_ID")
        .ok()
        .filter(|id| !id.trim().is_empty())
}

pub(super) fn resolve(input: Option<&str>) -> Result<String> {
    select(configured().as_deref(), input)
}

fn select(host: Option<&str>, input: Option<&str>) -> Result<String> {
    let id = host
        .or_else(|| input.filter(|id| !id.trim().is_empty()))
        .unwrap_or(MYTHOS_CLIENT_ID);
    validate(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_to_mythos_and_respects_host_policy() {
        assert_eq!(select(None, None).unwrap(), MYTHOS_CLIENT_ID);
        assert_eq!(select(None, Some("  ")).unwrap(), MYTHOS_CLIENT_ID);
        assert_eq!(select(None, Some(" custom-app ")).unwrap(), "custom-app");
        assert_eq!(
            select(Some("host-app"), Some("custom-app")).unwrap(),
            "host-app"
        );
        assert!(select(Some("bad"), None).is_err());
        assert!(validate("ghp_not-a-client-id").is_err());
        assert!(validate("injected&scope=repo").is_err());
    }
}
