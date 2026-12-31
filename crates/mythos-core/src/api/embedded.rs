//! A project-scoped, file-backed bench for signed VM programs. It never touches field I/O,
//! running PLCs, firmware or a board. The verifier and slot transitions are shared with no-std.
use super::ApiState;
use crate::runtimes::{artifact_signing_bytes, ArtifactSecuritySnapshot, RetainStore};
use crate::storage::ControllerStorage;
use axum::{
    extract::{Path, State},
    http::StatusCode,
    Extension, Json,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use mythos_logic_runtime_core::{
    banks::{self, Bank, Banks, Phase, Slot, Target, Verified},
    envelope_size, write_envelope, Runtime,
};
use mythos_module::protocol::{RouteScope, RuntimeProgram};
use mythos_pal::PlatformShm;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{fs, path::PathBuf, sync::Arc};

type Error = (StatusCode, Json<Value>);
type Reply = Result<Json<Value>, Error>;

fn error(status: StatusCode, why: impl ToString) -> Error {
    (status, Json(json!({"error":why.to_string()})))
}
fn invalid(why: impl ToString) -> Error {
    error(StatusCode::UNPROCESSABLE_ENTITY, why)
}
fn conflict(why: impl ToString) -> Error {
    error(StatusCode::CONFLICT, why)
}
fn storage_error(why: impl ToString) -> Error {
    error(StatusCode::INTERNAL_SERVER_ERROR, why)
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Package {
    key_id: String,
    message_b64: String,
    signature_b64: String,
}

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum Operation {
    Prepare {
        program: String,
        revision: u64,
        budget: u32,
    },
    Stage {
        artifact: Package,
    },
    Activate {
        revision: u64,
    },
    Discard {
        revision: u64,
    },
    Rollback {
        revision: u64,
    },
    Boot {
        revision: u64,
    },
}

pub async fn status<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path((id, target)): Path<(String, Target)>,
) -> Reply {
    let project = super::project_at_door(&state.storage, &id)?;
    transaction(state.storage, project, target, None).await
}

pub async fn manage<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path((id, target)): Path<(String, Target)>,
    identity: Option<Extension<crate::auth::Identity>>,
    Json(op): Json<Operation>,
) -> Reply {
    let _stable = super::CONFIG_SAVES.read().await;
    let project = super::project_at_door(&state.storage, &id)?;
    if let Operation::Prepare {
        program,
        revision,
        budget,
    } = op
    {
        if !crate::runtimes::is_valid_runtime_id(&program)
            || !(1..=banks::MAX_REVISION).contains(&revision)
            || !(1..=banks::MAX_BUDGET).contains(&budget)
        {
            return Err(invalid(
                "provide a program, positive safe integer revision and 1–5000000 instructions",
            ));
        }
        let service = state
            .services
            .as_ref()
            .and_then(|s| s.get("logic"))
            .ok_or_else(|| {
                error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "Logic module is unavailable",
                )
            })?;
        let dir = state.storage.project_dir(&project).map_err(invalid)?;
        let reply = crate::services::forward(
            &service,
            crate::services::Forward {
                scope: RouteScope::Project,
                method: "POST".into(),
                rest: format!("/programs/{program}/build"),
                query: Default::default(),
                body: None,
                identity: identity.map(|Extension(i)| i),
                project: Some((project, dir)),
                catalog: Some(state.tag_catalog),
            },
        )
        .await;
        if reply.status != 200 {
            return Err((
                StatusCode::from_u16(reply.status).unwrap_or(StatusCode::BAD_GATEWAY),
                Json(reply.body),
            ));
        }
        let built: RuntimeProgram =
            serde_json::from_value(reply.body["instance"]["program"].clone()).map_err(invalid)?;
        return tokio::task::spawn_blocking(move || prepare(built, target, revision, budget))
            .await
            .map_err(storage_error)?;
    }
    transaction(state.storage, project, target, Some(op)).await
}

fn prepare(mut built: RuntimeProgram, target: Target, revision: u64, budget: u32) -> Reply {
    let payload = hex::decode(&built.code).map_err(invalid)?;
    let mut envelope =
        vec![0; envelope_size(payload.len()).ok_or_else(|| invalid("program too large"))?];
    write_envelope(
        &mut envelope,
        &payload,
        target.id(),
        target.limits(),
        budget,
    )
    .map_err(|e| invalid(format!("cannot build this target: {e:?}")))?;
    built.code = hex::encode(envelope);
    let bytes = artifact_signing_bytes(&built, target.id(), Some(revision)).map_err(invalid)?;
    banks::inspect(&bytes, target).map_err(invalid)?;
    Ok(Json(json!({
        "message_b64": STANDARD.encode(&bytes),
        "name": built.name,
        "version": built.version,
        "revision": revision,
        "target": target,
        "budget": budget,
    })))
}

async fn transaction(
    storage: Arc<ControllerStorage>,
    project: String,
    target: Target,
    op: Option<Operation>,
) -> Reply {
    tokio::task::spawn_blocking(move || {
        let system = storage
            .system_dir()
            .join("embedded")
            .join(&project)
            .join(target.id().to_string());
        // Independent from project editing. Serialize the read, trial and commit for this bench.
        storage.editing_project(&format!("embedded/{project}/{}", target.id()), || {
            let mut bench = Bench::open(&storage, system, target)?;
            let trust = RetainStore::new(storage.clone())
                .artifact_security()
                .map_err(storage_error)?;
            let Some(op) = op else {
                return Ok(Json(bench.status(&trust)));
            };
            let result = bench.apply(&trust, op)?;
            let mut status = bench.status(&trust);
            status["result"] = result;
            Ok(Json(status))
        })
    })
    .await
    .map_err(storage_error)?
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Journal {
    version: u8,
    target: Target,
    banks: Banks,
}

struct Bench<'a> {
    storage: &'a ControllerStorage,
    dir: PathBuf,
    target: Target,
    banks: Banks,
}

fn key_material<const N: usize>(encoded: &str) -> Result<[u8; N], String> {
    STANDARD
        .decode(encoded)
        .map_err(|_| "invalid base64".to_string())?
        .try_into()
        .map_err(|_| "wrong Ed25519 key or signature length".to_string())
}

impl Package {
    fn verify<'a>(
        &self,
        bytes: &'a [u8],
        target: Target,
        trust: &ArtifactSecuritySnapshot,
    ) -> Result<Verified<'a>, String> {
        let key = trust
            .keys
            .iter()
            .find(|k| k.key_id == self.key_id)
            .ok_or("unknown producer key")?;
        if key.revoked {
            return Err("revoked producer key".into());
        }
        banks::verify(
            bytes,
            target,
            &key_material(&key.public_key_b64)?,
            &key_material(&self.signature_b64)?,
        )
        .map_err(str::to_owned)
    }
}

fn scan<const MEMORY: usize>(image: &Verified<'_>) -> Result<u32, String> {
    let m = image.message();
    let (mut vm, info) =
        Runtime::<MEMORY, 64, 16>::load_envelope(m.envelope, m.info.target_profile)
            .map_err(|e| format!("load failed: {e:?}"))?;
    vm.start().map_err(|e| format!("start failed: {e:?}"))?;
    let report = vm
        .scan(0, info.cycle_budget)
        .map_err(|e| format!("first scan failed: {e:?}"))?;
    vm.stop();
    Ok(report.instructions)
}

impl<'a> Bench<'a> {
    fn open(storage: &'a ControllerStorage, dir: PathBuf, target: Target) -> Result<Self, Error> {
        let banks = match fs::read(dir.join("selector.json")) {
            Ok(bytes) => {
                let record: Journal = serde_json::from_slice(&bytes).map_err(storage_error)?;
                if record.version != 1 || record.target != target {
                    return Err(storage_error("wrong bank selector version or target"));
                }
                record.banks.validate().map_err(storage_error)?;
                record.banks
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if dir.join("A.json").try_exists().map_err(storage_error)?
                    || dir.join("B.json").try_exists().map_err(storage_error)?
                {
                    return Err(storage_error("selector missing for existing slots"));
                }
                Banks::default()
            }
            Err(e) => return Err(storage_error(e)),
        };
        Ok(Self {
            storage,
            dir,
            target,
            banks,
        })
    }
    fn save(&self) -> Result<(), Error> {
        let record = Journal {
            version: 1,
            target: self.target,
            banks: self.banks,
        };
        let bytes = serde_json::to_vec(&record).map_err(storage_error)?;
        self.storage
            .atomic_write_file(&self.dir.join("selector.json"), &bytes)
            .map_err(storage_error)
    }
    fn path(&self, bank: Bank) -> PathBuf {
        self.dir.join(match bank {
            Bank::A => "A.json",
            Bank::B => "B.json",
        })
    }

    fn with_slot<T>(
        &self,
        slot: Slot,
        trust: &ArtifactSecuritySnapshot,
        f: impl FnOnce(&Verified<'_>, &str) -> Result<T, String>,
    ) -> Result<T, String> {
        let data = fs::read(self.path(slot.bank)).map_err(|e| format!("slot read failed: {e}"))?;
        let artifact: Package =
            serde_json::from_slice(&data).map_err(|e| format!("invalid slot: {e}"))?;
        let message = STANDARD
            .decode(&artifact.message_b64)
            .map_err(|_| "invalid message encoding")?;
        let verified = artifact.verify(&message, self.target, trust)?;
        if !verified.matches(slot) {
            return Err("slot does not match its recorded revision and digest".into());
        }
        f(&verified, &artifact.key_id)
    }

    fn status(&self, trust: &ArtifactSecuritySnapshot) -> Value {
        let describe =
            |slot: Slot| {
                self.with_slot(slot, trust, |image, key| {
                let m = image.message();
                Ok(json!({
                    "bank": slot.bank, "revision": slot.revision, "verified": true,
                    "key_id": key, "program": m.name, "version": m.version,
                    "budget": m.info.cycle_budget, "memory": m.info.artifact.memory_size,
                }))
            }).unwrap_or_else(|why| json!({
                "bank": slot.bank, "revision": slot.revision, "verified": false, "error": why,
            }))
            };
        let limits = self.target.limits();
        let other = self.banks.other().map(|(phase, slot)| {
            let mut info = describe(slot);
            info["phase"] = json!(phase);
            info
        });
        json!({
            "mode": "host_trial", "target": self.target, "target_profile": self.target.id(),
            "limits": {
                "memory": limits.memory, "code": self.target.max_code(),
                "stack": limits.stack_depth, "calls": limits.call_depth,
                "budget": banks::MAX_BUDGET,
            },
            "highest_revision": self.banks.highest(),
            "active": self.banks.active().map(describe),
            "other": other,
        })
    }

    fn test_slot(
        &self,
        slot: Slot,
        trust: &ArtifactSecuritySnapshot,
        promote: bool,
    ) -> Result<(Banks, u32), String> {
        self.with_slot(slot, trust, |verified, _| {
            let instructions = match self.target {
                Target::Rp2040 => scan::<{ 64 * 1024 }>(verified)?,
                Target::Esp32 => scan::<{ 128 * 1024 }>(verified)?,
            };
            let mut next = self.banks;
            if promote {
                next.confirm(verified)?;
            }
            Ok((next, instructions))
        })
    }

    fn boot(&mut self, trust: &ArtifactSecuritySnapshot) -> Result<Value, Error> {
        let interrupted = matches!(self.banks.other(), Some((Phase::Trial, _)));
        if interrupted {
            self.banks.discard();
            self.save()?;
        }
        let active = self
            .banks
            .active()
            .ok_or_else(|| invalid("no confirmed slot to boot"))?;
        match self.test_slot(active, trust, false) {
            Ok((_, instructions)) => Ok(
                json!({"outcome":if interrupted {"recovered"} else {"booted"},"instructions":instructions}),
            ),
            Err(reason) => {
                let Some((Phase::Previous, previous)) = self.banks.other() else {
                    return Err(invalid(format!("boot blocked: {reason}. No previous slot")));
                };
                let (next, instructions) =
                    self.test_slot(previous, trust, true).map_err(|why| {
                        invalid(format!("boot blocked: {reason}. Fallback failed: {why}"))
                    })?;
                self.banks = next;
                self.save()?;
                Ok(json!({"outcome":"rolled_back","reason":reason,"instructions":instructions}))
            }
        }
    }

    fn apply(&mut self, trust: &ArtifactSecuritySnapshot, op: Operation) -> Result<Value, Error> {
        match op {
            Operation::Prepare { .. } => unreachable!("handled before opening the bench"),
            Operation::Stage { artifact } => {
                let message = STANDARD.decode(&artifact.message_b64).map_err(invalid)?;
                let verified = artifact
                    .verify(&message, self.target, trust)
                    .map_err(invalid)?;
                let mut next = self.banks;
                let slot = next.stage(&verified).map_err(conflict)?;
                // Unlink the previous fallback before reusing its slot. A reset here still
                // selects the confirmed image. Only a verified read-back publishes the candidate.
                self.banks.discard();
                self.save()?;
                self.storage
                    .atomic_write_file(
                        &self.path(slot.bank),
                        &serde_json::to_vec(&artifact).map_err(storage_error)?,
                    )
                    .map_err(storage_error)?;
                self.with_slot(slot, trust, |_, _| Ok(()))
                    .map_err(storage_error)?;
                self.banks = next;
                self.save()?;
                Ok(json!({"outcome":"staged"}))
            }
            Operation::Activate { revision } => {
                let candidate = self.banks.begin_trial(revision).map_err(conflict)?;
                self.save()?;
                match self.test_slot(candidate, trust, true) {
                    Ok((next, instructions)) => {
                        self.banks = next;
                        self.save()?;
                        Ok(json!({"outcome":"activated","instructions":instructions}))
                    }
                    Err(reason) => {
                        let fallback = match self.boot(trust) {
                            Ok(_) => {
                                "previously confirmed slot passed its recovery scan".to_string()
                            }
                            Err((status, body)) if status == StatusCode::UNPROCESSABLE_ENTITY => {
                                body["error"]
                                    .as_str()
                                    .unwrap_or("recovery blocked")
                                    .to_owned()
                            }
                            Err(e) => return Err(e),
                        };
                        Err(invalid(format!("trial rejected: {reason}. {fallback}")))
                    }
                }
            }
            Operation::Boot { revision } => {
                if self.banks.highest() != revision {
                    return Err(conflict("bank state changed, refresh and review"));
                }
                self.boot(trust)
            }
            Operation::Rollback { revision } => {
                let previous = self
                    .banks
                    .expected(Phase::Previous, revision)
                    .map_err(conflict)?;
                let (next, instructions) =
                    self.test_slot(previous, trust, true).map_err(invalid)?;
                self.banks = next;
                self.save()?;
                Ok(json!({"outcome":"rolled_back","instructions":instructions}))
            }
            Operation::Discard { revision } => {
                self.banks
                    .expected(Phase::Staged, revision)
                    .map_err(conflict)?;
                self.banks.discard();
                self.save()?;
                Ok(json!({"outcome":"discarded"}))
            }
        }
    }
}
