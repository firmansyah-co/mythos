//! The CLI signs on the engineer's machine. Only the signed package goes to the trial host.
use super::{call, Cli};
use base64::{engine::general_purpose::STANDARD, Engine};
use clap::Subcommand;
use mythos_logic_runtime_core::banks;
use ring::signature::{Ed25519KeyPair, KeyPair};
use serde_json::{json, Value};
use std::{io::Write, path::PathBuf};

#[derive(Debug, Subcommand)]
pub(super) enum Action {
    /// Read both slots and the highest revision ever staged.
    Status,
    /// Build a saved program, sign locally and write the portable package to a new file.
    Build {
        program: String,
        #[arg(long)]
        revision: u64,
        #[arg(long)]
        budget: u32,
        #[arg(long)]
        key_id: String,
        /// Base64 PKCS#8 key file or the private generation response, read locally.
        #[arg(long)]
        private_key: PathBuf,
        #[arg(long)]
        out: PathBuf,
    },
    /// Verify and stage a signed package, replacing any previous fallback.
    Stage {
        file: PathBuf,
        #[arg(long)]
        yes: bool,
    },
    /// Verify the staged revision and confirm it only after a successful scan.
    Activate { revision: u64 },
    /// Remove an untested revision. Its number remains reserved.
    Discard { revision: u64 },
    /// Test the last confirmed slot after a reset. Pass highest_revision from status.
    Boot { revision: u64 },
    /// Recheck and return to the named previous revision.
    Rollback { revision: u64 },
}

impl Action {
    pub(super) fn execute(&self, cli: &Cli, path: &str, target: &str) -> Result<Value, String> {
        let post = |body: Value| call(cli, "POST", path, Some(body));
        match self {
            Self::Status => call(cli, "GET", path, None),
            Self::Build {
                program,
                revision,
                budget,
                key_id,
                private_key,
                out,
            } => {
                let target = serde_json::from_value::<banks::Target>(json!(target))
                    .map_err(|e| e.to_string())?;
                let data = post(
                    json!({"operation":"prepare","program":program,"revision":revision,"budget":budget}),
                )?;
                let encoded = data["message_b64"]
                    .as_str()
                    .ok_or("missing signing message")?;
                let bytes = STANDARD
                    .decode(encoded)
                    .map_err(|_| "invalid signing message")?;
                let message = banks::inspect(&bytes, target)?;
                if message.revision != *revision
                    || message.info.cycle_budget != *budget
                    || data["name"] != message.name
                    || data["version"] != message.version
                {
                    return Err("prepared program does not match the request".into());
                }
                let file = std::fs::read_to_string(private_key)
                    .map_err(|e| format!("cannot read producer key: {e}"))?;
                let generated = serde_json::from_str::<Value>(&file).ok();
                let key = generated
                    .as_ref()
                    .and_then(|v| v["private_key_pkcs8_b64"].as_str())
                    .unwrap_or(file.trim());
                let key = STANDARD.decode(key).map_err(|_| "invalid base64 key")?;
                let pair = Ed25519KeyPair::from_pkcs8_maybe_unchecked(&key)
                    .map_err(|_| "invalid Ed25519 PKCS#8 key")?;
                let policy = call(cli, "GET", "/api/v1/system/artifact-security", None)?;
                let public = STANDARD.encode(pair.public_key().as_ref());
                if !policy["keys"].as_array().is_some_and(|keys| {
                    keys.iter().any(|k| {
                        k["key_id"] == *key_id
                            && k["revoked"] == false
                            && k["public_key_b64"] == public
                    })
                }) {
                    return Err("producer key does not match a trusted, non-revoked key".into());
                }
                let package = json!({"key_id":key_id,"message_b64":encoded,"signature_b64":STANDARD.encode(pair.sign(&bytes).as_ref())});
                let mut file = std::fs::File::create_new(out)
                    .map_err(|e| format!("cannot create package: {e}"))?;
                file.write_all(package.to_string().as_bytes())
                    .map_err(|e| format!("cannot write package: {e}"))?;
                Ok(
                    json!({"file":out,"target":target,"program":message.name,"version":message.version,"revision":revision,"budget":budget,"key_id":key_id}),
                )
            }
            Self::Stage { yes: false, .. } => {
                Err("confirm replacing the inactive slot with --yes".into())
            }
            Self::Stage { file, yes: true } => {
                let content =
                    std::fs::read(file).map_err(|e| format!("cannot read package: {e}"))?;
                let artifact: Value =
                    serde_json::from_slice(&content).map_err(|_| "invalid package JSON")?;
                if !artifact.as_object().is_some_and(|obj| {
                    obj.len() == 3
                        && ["key_id", "message_b64", "signature_b64"]
                            .iter()
                            .all(|k| artifact[*k].is_string())
                }) {
                    return Err("expected only a key ID, signed message and signature".into());
                }
                post(json!({"operation":"stage","artifact":artifact}))
            }
            Self::Activate { revision } => {
                post(json!({"operation":"activate","revision":revision}))
            }
            Self::Discard { revision } => post(json!({"operation":"discard","revision":revision})),
            Self::Boot { revision } => post(json!({"operation":"boot","revision":revision})),
            Self::Rollback { revision } => {
                post(json!({"operation":"rollback","revision":revision}))
            }
        }
    }
}
