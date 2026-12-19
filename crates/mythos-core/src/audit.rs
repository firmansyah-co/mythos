//! Durable, tamper-evident host audit records.
//!
//! Records are append-only JSON lines with a SHA-256 hash chain. This is an integrity ledger,
//! not a signature system. A later verifier can anchor the chain to a key or external trust root
//! without changing the record format.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use thiserror::Error;

const FILE_NAME: &str = "audit.jsonl";
const MAX_QUERY: usize = 1000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AuditRecord {
    pub seq: u64,
    pub timestamp_ms: u64,
    pub actor: String,
    pub action: String,
    pub target: String,
    pub value: Option<serde_json::Value>,
    pub outcome: String,
    pub previous_hash: String,
    pub hash: String,
}

#[derive(Debug, Error)]
pub enum AuditError {
    #[error("audit storage I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("audit record JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("audit ledger is corrupt at record {seq}: {reason}")]
    Corrupt { seq: u64, reason: String },
    #[error("audit sequence is exhausted")]
    SequenceExhausted,
}

#[derive(Serialize)]
struct HashInput<'a> {
    seq: u64,
    timestamp_ms: u64,
    actor: &'a str,
    action: &'a str,
    target: &'a str,
    value: &'a Option<serde_json::Value>,
    outcome: &'a str,
    previous_hash: &'a str,
}

#[derive(Debug)]
pub struct AuditLedger {
    path: PathBuf,
    lock: Mutex<()>,
}

impl AuditLedger {
    pub fn new(system_dir: impl AsRef<Path>) -> Self {
        Self {
            path: system_dir.as_ref().join(FILE_NAME),
            lock: Mutex::new(()),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn append(
        &self,
        actor: impl Into<String>,
        action: impl Into<String>,
        target: impl Into<String>,
        value: Option<serde_json::Value>,
        outcome: impl Into<String>,
    ) -> Result<AuditRecord, AuditError> {
        let _guard = self.lock.lock().expect("audit lock poisoned");
        let records = self.read_all_locked()?;
        let previous = records.last();
        let seq = previous
            .map(|record| {
                record
                    .seq
                    .checked_add(1)
                    .ok_or(AuditError::SequenceExhausted)
            })
            .transpose()?
            .unwrap_or(0);
        let previous_hash = previous
            .map(|record| record.hash.clone())
            .unwrap_or_default();
        let mut record = AuditRecord {
            seq,
            timestamp_ms: now_unix_ms(),
            actor: actor.into(),
            action: action.into(),
            target: target.into(),
            value,
            outcome: outcome.into(),
            previous_hash,
            hash: String::new(),
        };
        record.hash = hash_record(&record)?;
        fs::create_dir_all(self.path.parent().unwrap_or_else(|| Path::new(".")))?;
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)?;
        let mut line = serde_json::to_vec(&record)?;
        line.push(b'\n');
        file.write_all(&line)?;
        file.sync_data()?;
        Ok(record)
    }

    pub fn read(&self, limit: usize) -> Result<Vec<AuditRecord>, AuditError> {
        let _guard = self.lock.lock().expect("audit lock poisoned");
        let mut records = self.read_all_locked()?;
        let limit = limit.clamp(1, MAX_QUERY);
        if records.len() > limit {
            records.drain(..records.len() - limit);
        }
        Ok(records)
    }

    fn read_all_locked(&self) -> Result<Vec<AuditRecord>, AuditError> {
        let file = match fs::File::open(&self.path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error.into()),
        };
        let mut records = Vec::new();
        let mut expected_seq = 0;
        let mut previous_hash = String::new();
        for line in BufReader::new(file).lines() {
            let line = line?;
            let record: AuditRecord = serde_json::from_str(&line)?;
            if record.seq != expected_seq {
                return Err(AuditError::Corrupt {
                    seq: record.seq,
                    reason: format!("expected sequence {expected_seq}"),
                });
            }
            if record.previous_hash != previous_hash {
                return Err(AuditError::Corrupt {
                    seq: record.seq,
                    reason: "previous hash does not match the chain".into(),
                });
            }
            let actual = hash_record(&record)?;
            if record.hash != actual {
                return Err(AuditError::Corrupt {
                    seq: record.seq,
                    reason: "record hash does not match its contents".into(),
                });
            }
            previous_hash = record.hash.clone();
            expected_seq = expected_seq
                .checked_add(1)
                .ok_or(AuditError::SequenceExhausted)?;
            records.push(record);
        }
        Ok(records)
    }
}

fn hash_record(record: &AuditRecord) -> Result<String, AuditError> {
    let input = HashInput {
        seq: record.seq,
        timestamp_ms: record.timestamp_ms,
        actor: &record.actor,
        action: &record.action,
        target: &record.target,
        value: &record.value,
        outcome: &record.outcome,
        previous_hash: &record.previous_hash,
    };
    Ok(hex::encode(Sha256::digest(serde_json::to_vec(&input)?)))
}

fn now_unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(u128::from(u64::MAX)) as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_form_a_hash_chain_and_survive_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = AuditLedger::new(dir.path());
        let first = ledger
            .append(
                "alice",
                "tag_write",
                "external.plant.temp",
                Some(serde_json::json!(42)),
                "confirmed",
            )
            .unwrap();
        let second = ledger
            .append(
                "alice",
                "tag_write",
                "external.plant.temp",
                Some(serde_json::json!(43)),
                "refused",
            )
            .unwrap();
        assert_eq!(first.seq, 0);
        assert_eq!(second.seq, 1);
        assert_eq!(second.previous_hash, first.hash);
        assert_eq!(
            AuditLedger::new(dir.path()).read(100).unwrap(),
            vec![first, second]
        );
    }

    #[test]
    fn tampering_is_detected_before_a_new_append() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = AuditLedger::new(dir.path());
        ledger
            .append("alice", "login", "", None, "success")
            .unwrap();
        let path = ledger.path();
        let mut text = fs::read_to_string(path).unwrap();
        text = text.replace("success", "failure");
        fs::write(path, text).unwrap();
        assert!(matches!(ledger.read(10), Err(AuditError::Corrupt { .. })));
        assert!(matches!(
            ledger.append("alice", "login", "", None, "success"),
            Err(AuditError::Corrupt { .. })
        ));
    }

    #[test]
    fn query_is_bounded_to_the_newest_records() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = AuditLedger::new(dir.path());
        for value in 0..3 {
            ledger
                .append("alice", "test", "", Some(serde_json::json!(value)), "ok")
                .unwrap();
        }
        let records = ledger.read(2).unwrap();
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].seq, 1);
        assert_eq!(records[1].seq, 2);
    }
}
