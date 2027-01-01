//! The controller retains a signing key and public recipients. The age identity and
//! trusted signer pin travel together in the operator's offline recovery kit.
use super::snapshot::Snapshot;
use crate::storage::{atomic_write_private, ControllerStorage};
use age::{pq, secrecy::ExposeSecret};
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use ring::signature::{Ed25519KeyPair, KeyPair, UnparsedPublicKey, ED25519};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::PathBuf,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

static WRITES: Mutex<()> = Mutex::new(());
pub const LIMIT: usize = 60 * 1024 * 1024;
const CAPACITY: u64 = 512 * 1024 * 1024;

pub(super) fn hash(bytes: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub(super) fn dir(storage: &ControllerStorage) -> PathBuf {
    storage.system_dir().join("recovery")
}

fn signer(storage: &ControllerStorage, create: bool) -> Result<Ed25519KeyPair> {
    let _lock = WRITES.lock().unwrap_or_else(|e| e.into_inner());
    let path = dir(storage).join("signer.pk8");
    if create && !path.try_exists()? {
        fs::create_dir_all(dir(storage))?;
        let key = Ed25519KeyPair::generate_pkcs8(&ring::rand::SystemRandom::new())
            .map_err(|_| anyhow::anyhow!("Cannot generate signing key"))?;
        atomic_write_private(&path, key.as_ref())?;
    }
    Ed25519KeyPair::from_pkcs8(&fs::read(path)?)
        .map_err(|_| anyhow::anyhow!("Cannot read signing key"))
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub(super) struct PublicKey {
    recipient: String,
    signer: String,
}

impl PublicKey {
    pub fn check(&self, storage: &ControllerStorage) -> Result<pq::Recipient> {
        ensure!(
            self.signer == STANDARD.encode(signer(storage, false)?.public_key()),
            "Use a recovery kit generated on this controller"
        );
        self.recipient
            .parse()
            .map_err(|_| anyhow::anyhow!("Invalid recovery recipient"))
    }
    pub fn id(&self) -> String {
        hash(&self.recipient)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Kit {
    pub public: PublicKey,
    identity: String,
}

pub(super) fn generate(storage: &ControllerStorage) -> Result<Kit> {
    let key = pq::Identity::generate();
    Ok(Kit {
        public: PublicKey {
            recipient: key.to_public().to_string(),
            signer: STANDARD.encode(signer(storage, true)?.public_key()),
        },
        identity: key.to_string().expose_secret().to_owned(),
    })
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Info {
    format: u32,
    project: String,
    source: Option<String>,
    host_version: String,
    created_unix_ms: u64,
    key_id: String,
    signer: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Packet {
    pub id: String,
    info: Info,
    signature: String,
    payload: String,
}

impl Packet {
    fn digest(info: &Info, payload: &str) -> Result<String> {
        Ok(hash(serde_json::to_vec(&(info, hash(payload)))?))
    }

    pub fn seal(
        storage: &ControllerStorage,
        snapshot: &Snapshot,
        public: &PublicKey,
        source: Option<String>,
    ) -> Result<Self> {
        let recipient = public.check(storage)?;
        let info = Info {
            format: 1,
            project: snapshot.root.clone(),
            source,
            host_version: env!("CARGO_PKG_VERSION").into(),
            created_unix_ms: SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as u64,
            key_id: public.id(),
            signer: public.signer.clone(),
        };
        let encoded = age::encrypt(&recipient, &serde_json::to_vec(snapshot)?)
            .context("Encryption failed")?;
        let payload = STANDARD.encode(encoded);
        let id = Self::digest(&info, &payload)?;
        let signature = STANDARD.encode(signer(storage, false)?.sign(id.as_bytes()));
        Ok(Self {
            id,
            info,
            signature,
            payload,
        })
    }

    pub fn verify(&self) -> Result<()> {
        ensure!(
            self.info.format == 1,
            "Unsupported recovery archive version"
        );
        ensure!(
            crate::storage::is_valid_new_project_id(&self.info.project)
                && self.info.source.as_ref().is_none_or(|s| s.len() <= 256)
                && self.info.host_version.len() <= 128
                && self.info.key_id.len() == 64
                && !self.payload.is_empty()
                && self.id == Self::digest(&self.info, &self.payload)?,
            "Archive checksum mismatch"
        );
        UnparsedPublicKey::new(&ED25519, STANDARD.decode(&self.info.signer)?)
            .verify(self.id.as_bytes(), &STANDARD.decode(&self.signature)?)
            .map_err(|_| anyhow::anyhow!("Invalid archive signature"))
    }

    pub fn open(&self, key: &Kit) -> Result<Snapshot> {
        self.verify()?;
        ensure!(
            self.info.signer == key.public.signer,
            "Archive signer differs from recovery kit"
        );
        let identity: pq::Identity = key
            .identity
            .parse()
            .map_err(|_| anyhow::anyhow!("Invalid recovery identity"))?;
        ensure!(
            identity.to_public().to_string() == key.public.recipient
                && key.public.id() == self.info.key_id,
            "Wrong recovery kit"
        );
        let plain = age::decrypt(&identity, &STANDARD.decode(&self.payload)?)
            .map_err(|_| anyhow::anyhow!("Decryption failed"))?;
        let snapshot: Snapshot =
            serde_json::from_slice(&plain).context("Invalid archive contents")?;
        ensure!(
            snapshot.root == self.info.project,
            "Project manifest mismatch"
        );
        Ok(snapshot)
    }

    pub fn summary(&self) -> Value {
        json!({
            "id": self.id, "project": self.info.project, "source": self.info.source,
            "created_unix_ms": self.info.created_unix_ms, "host_version": self.info.host_version,
            "key_id": self.info.key_id, "bytes": self.payload.len(),
        })
    }
}

fn path(storage: &ControllerStorage, id: &str) -> Result<PathBuf> {
    ensure!(
        id.len() == 64
            && id
                .bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
        "Invalid archive id"
    );
    Ok(dir(storage).join("archives").join(format!("{id}.json")))
}

pub(super) fn read(storage: &ControllerStorage, id: &str) -> Result<Packet> {
    let path = path(storage, id)?;
    let meta = fs::symlink_metadata(&path).context("Archive unavailable")?;
    ensure!(
        meta.is_file() && meta.len() <= LIMIT as u64,
        "Invalid archive file"
    );
    let packet: Packet = serde_json::from_slice(&fs::read(path)?)?;
    ensure!(packet.id == id, "Archive id mismatch");
    packet.verify()?;
    Ok(packet)
}

pub(super) fn list(storage: &ControllerStorage) -> Result<Value> {
    let base = dir(storage).join("archives");
    let mut entries = vec![];
    if base.try_exists()? {
        for entry in fs::read_dir(base)? {
            let file = entry?.path();
            if file.extension().is_none_or(|s| s != "json") {
                continue;
            }
            let Some(id) = file.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            entries.push(match read(storage, id) {
                Ok(packet) => packet.summary(),
                Err(e) => json!({"id":id,"error":e.to_string()}),
            });
        }
    }
    entries.sort_by_key(|v| std::cmp::Reverse(v["created_unix_ms"].as_u64()));
    Ok(json!({"archives":entries}))
}

pub(super) fn store(storage: &ControllerStorage, packet: &Packet) -> Result<Value> {
    packet.verify()?;
    let path = path(storage, &packet.id)?;
    let bytes = serde_json::to_vec(packet)?;
    ensure!(bytes.len() <= LIMIT, "Encrypted archive exceeds 60 MiB");
    let _lock = WRITES.lock().unwrap_or_else(|e| e.into_inner());
    let base = dir(storage).join("archives");
    fs::create_dir_all(&base)?;
    let mut count = 1;
    let mut used = bytes.len() as u64;
    for entry in fs::read_dir(&base)? {
        let item = entry?;
        if item.path() != path {
            count += 1;
            used += item.metadata()?.len();
        }
    }
    ensure!(
        used <= CAPACITY && count <= 128,
        "Recovery storage full (128 archives or 512 MiB). Export and remove an old archive"
    );
    atomic_write_private(&path, &bytes)?;
    Ok(read(storage, &packet.id)?.summary())
}

pub(super) fn remove(storage: &ControllerStorage, id: &str) -> Result<Value> {
    let _lock = WRITES.lock().unwrap_or_else(|e| e.into_inner());
    fs::remove_file(path(storage, id)?)?;
    Ok(json!({"removed":id}))
}
