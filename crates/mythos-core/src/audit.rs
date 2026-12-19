//! Durable, tamper-evident host audit records.
//!
//! Records are append-only JSON lines with a SHA-256 hash chain. This is an integrity ledger,
//! not a signature system. A later verifier can anchor the chain to a key or external trust root
//! without changing the record format.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use thiserror::Error;

const FILE_NAME: &str = "audit.jsonl";
const ARCHIVES: &str = "audit-archives";
const MAX_QUERY: usize = 1000;
/// The audit ledger is deliberately bounded. Once a quota is reached, new audited actions fail
/// closed until an engineer archives and rotates the ledger. Silent pruning would break the hash
/// chain and make a successful write look unaudited.
const DEFAULT_MAX_RECORDS: usize = 100_000;
const DEFAULT_MAX_BYTES: u64 = 16 * 1024 * 1024;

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
    #[error("provide a rotation reason of 1–240 characters")]
    InvalidReason,
    #[error("the audit ledger has no new records to archive")]
    NoRecords,
    #[error("the audit ledger changed, refresh and review its newest entry before rotating")]
    Changed,
    #[error("audit rotation to {archive} completed but directory sync failed: {source}. Refresh before retrying")]
    UncertainRotation {
        archive: String,
        source: std::io::Error,
    },
    #[error("audit sequence is exhausted")]
    SequenceExhausted,
    #[error("audit retention limit reached (maximum {max_records} records or {max_bytes} bytes)")]
    RetentionLimit { max_records: usize, max_bytes: u64 },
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
    max_records: usize,
    max_bytes: u64,
}

impl AuditLedger {
    pub fn new(system_dir: impl AsRef<Path>) -> Self {
        Self::with_limits(system_dir, DEFAULT_MAX_RECORDS, DEFAULT_MAX_BYTES)
    }

    fn with_limits(system_dir: impl AsRef<Path>, max_records: usize, max_bytes: u64) -> Self {
        Self {
            path: system_dir.as_ref().join(FILE_NAME),
            lock: Mutex::new(()),
            max_records: max_records.max(1),
            max_bytes: max_bytes.max(1),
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
        let _sidecar = self.lock_directory()?;
        let mut file = self.open_locked()?;
        let records = read_all_locked(&mut file)?;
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
        let mut line = serde_json::to_vec(&record)?;
        line.push(b'\n');
        let current_bytes = file.metadata()?.len();
        if records.len() >= self.max_records
            || current_bytes.saturating_add(line.len() as u64) > self.max_bytes
        {
            return Err(AuditError::RetentionLimit {
                max_records: self.max_records,
                max_bytes: self.max_bytes,
            });
        }
        file.write_all(&line)?;
        file.sync_data()?;
        Ok(record)
    }

    pub fn read(&self, limit: usize) -> Result<Vec<AuditRecord>, AuditError> {
        let _guard = self.lock.lock().expect("audit lock poisoned");
        let _sidecar = self.lock_directory()?;
        let mut file = self.open_locked()?;
        let mut records = read_all_locked(&mut file)?;
        let limit = limit.clamp(1, MAX_QUERY);
        if records.len() > limit {
            records.drain(..records.len() - limit);
        }
        Ok(records)
    }

    /// Serialize on a stable path. An active-file lock alone would let a waiting
    /// writer append to the retired inode after a successful rotation.
    fn lock_directory(&self) -> Result<fs::File, AuditError> {
        fs::create_dir_all(self.path.parent().unwrap_or_else(|| Path::new(".")))?;
        let sidecar = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(self.path.with_extension("lock"))?;
        sidecar.lock()?;
        Ok(sidecar)
    }

    /// Seal the validated active file, including a full one. The first entry in
    /// the next segment names the preceding segment and its terminal hash.
    pub fn rotate(
        &self,
        actor: String,
        reason: &str,
        expected_hash: &str,
    ) -> Result<String, AuditError> {
        let reason = reason.trim();
        if reason.is_empty() || reason.chars().count() > 240 {
            return Err(AuditError::InvalidReason);
        }
        let _guard = self.lock.lock().expect("audit lock poisoned");
        let _sidecar = self.lock_directory()?;
        let mut current = self.open_locked()?;
        let records = read_all_locked(&mut current)?;
        let head = records.last().ok_or(AuditError::NoRecords)?;
        if head.hash != expected_hash {
            return Err(AuditError::Changed);
        }
        if records.len() == 1 && head.action == "audit_rotate" {
            return Err(AuditError::NoRecords);
        }

        let timestamp_ms = now_unix_ms();
        let name = format!("audit-{timestamp_ms}-{:016x}.jsonl", rand::random::<u64>());
        let mut continuity = AuditRecord {
            seq: 0,
            timestamp_ms,
            actor,
            action: "audit_rotate".into(),
            target: name.clone(),
            value: Some(serde_json::json!({
                "previous_seq": head.seq,
                "previous_hash": head.hash,
                "reason": reason,
            })),
            outcome: "completed".into(),
            previous_hash: String::new(),
            hash: String::new(),
        };
        continuity.hash = hash_record(&continuity)?;
        let mut line = serde_json::to_vec(&continuity)?;
        line.push(b'\n');
        // A rotation request must never truncate a working ledger. Check the
        // next segment against the quota before creating even the archive.
        if line.len() as u64 > self.max_bytes {
            return Err(AuditError::RetentionLimit {
                max_records: self.max_records,
                max_bytes: self.max_bytes,
            });
        }
        let parent = self.path.parent().unwrap_or_else(|| Path::new("."));
        let dir = parent.join(ARCHIVES);
        fs::create_dir_all(&dir)?;
        if !dir.symlink_metadata()?.is_dir() {
            return Err(
                std::io::Error::other("audit archive path must be a real directory").into(),
            );
        }
        let archive_path = dir.join(&name);
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        current.seek(SeekFrom::Start(0))?;
        let mut archive = options.open(&archive_path)?;
        let publish = (|| -> std::io::Result<()> {
            std::io::copy(&mut current, &mut archive)?;
            archive.sync_all()?;
            drop(archive);
            drop(current);
            #[cfg(unix)]
            {
                fs::File::open(&dir)?.sync_all()?;
                fs::File::open(parent)?.sync_all()?;
            }
            // This helper fsyncs the temporary file before the same-directory rename.
            crate::storage::atomic_write_private(&self.path, &line)
        })();
        if let Err(error) = publish {
            // Only files created exclusively by this request can be removed.
            let _ = fs::remove_file(&archive_path);
            return Err(error.into());
        }
        // Never discard the archive after the replacement has become visible.
        #[cfg(unix)]
        fs::File::open(parent)
            .and_then(|dir| dir.sync_all())
            .map_err(|source| AuditError::UncertainRotation {
                archive: name.clone(),
                source,
            })?;
        Ok(name)
    }

    fn open_locked(&self) -> Result<fs::File, AuditError> {
        // The ledger is serialized by the OS file lock before any seek or write. Open the file
        // read-write instead of with append semantics so recovery can truncate an unterminated
        // tail on Windows, where an append-only handle cannot change the file length.
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(&self.path)?;
        file.lock()?;
        Ok(file)
    }
}

/// Read and validate the ledger while the caller holds the OS file lock.
///
/// A process can be terminated after writing part of the final JSON line. The final line has no
/// newline in that case, so it is safe to discard that incomplete record and continue the chain.
/// A complete line that fails validation remains a hard corruption error. A valid final record
/// without a newline is normalized by adding the delimiter before the next append.
fn read_all_locked(file: &mut fs::File) -> Result<Vec<AuditRecord>, AuditError> {
    file.seek(SeekFrom::Start(0))?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    let mut records = Vec::new();
    let mut expected_seq = 0;
    let mut previous_hash = String::new();
    let mut offset = 0usize;
    let mut chunks = bytes.split_inclusive(|byte| *byte == b'\n').peekable();
    while let Some(chunk) = chunks.next() {
        let newline = chunk.last() == Some(&b'\n');
        let content = if newline {
            &chunk[..chunk.len() - 1]
        } else {
            chunk
        };
        let last = chunks.peek().is_none();
        let record = match serde_json::from_slice::<AuditRecord>(content) {
            Ok(record) => record,
            Err(_error) if last && !newline => {
                // Only an unterminated final line is recoverable. The preceding records have
                // already been checked, so truncating at this offset preserves their chain.
                file.set_len(offset as u64)?;
                file.seek(SeekFrom::End(0))?;
                file.sync_data()?;
                break;
            }
            Err(error) => return Err(error.into()),
        };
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
        offset += chunk.len();
        if last && !newline {
            // Keep line-oriented storage valid if a complete write reached disk without its
            // final delimiter.
            file.write_all(b"\n")?;
            file.sync_data()?;
        }
    }
    Ok(records)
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

    #[test]
    fn retention_limit_fails_closed_without_breaking_the_chain() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = AuditLedger::with_limits(dir.path(), 1, 1024 * 1024);
        let first = ledger
            .append("alice", "login", "", None, "success")
            .unwrap();
        assert!(matches!(
            ledger.append("alice", "logout", "", None, "success"),
            Err(AuditError::RetentionLimit { .. })
        ));
        assert_eq!(ledger.read(10).unwrap(), vec![first]);
    }

    #[test]
    fn byte_retention_limit_fails_before_partial_append() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = AuditLedger::with_limits(dir.path(), 100, 1);
        assert!(matches!(
            ledger.append("alice", "login", "", None, "success"),
            Err(AuditError::RetentionLimit { .. })
        ));
        assert!(ledger.read(10).unwrap().is_empty());
    }

    #[test]
    fn an_unterminated_final_write_is_discarded_before_the_next_append() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = AuditLedger::new(dir.path());
        let first = ledger
            .append("alice", "login", "", None, "success")
            .unwrap();
        let mut file = OpenOptions::new().append(true).open(ledger.path()).unwrap();
        file.write_all(br#"{"seq":1,"actor":"crashed"}"#).unwrap();
        file.sync_data().unwrap();
        drop(file);

        assert_eq!(ledger.read(10).unwrap(), vec![first.clone()]);
        let second = ledger
            .append("alice", "logout", "", None, "success")
            .unwrap();
        assert_eq!(second.seq, first.seq + 1);
        assert_eq!(ledger.read(10).unwrap(), vec![first, second]);
    }

    #[test]
    fn separate_ledger_instances_serialize_appends_with_the_os_lock() {
        use std::sync::{Arc, Barrier};
        use std::thread;

        let dir = tempfile::tempdir().unwrap();
        let start = Arc::new(Barrier::new(8));
        let mut workers = Vec::new();
        for index in 0..8 {
            let path = dir.path().to_path_buf();
            let start = Arc::clone(&start);
            workers.push(thread::spawn(move || {
                start.wait();
                AuditLedger::new(path)
                    .append(format!("worker-{index}"), "test", "", None, "ok")
                    .unwrap()
                    .seq
            }));
        }
        let mut sequences: Vec<u64> = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect();
        sequences.sort_unstable();
        assert_eq!(sequences, (0..8).collect::<Vec<_>>());
        assert_eq!(AuditLedger::new(dir.path()).read(100).unwrap().len(), 8);
    }

    #[test]
    fn rotate_full_ledger_keeps_bytes_and_resumes_after_restart() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = AuditLedger::with_limits(dir.path(), 2, 4096);
        ledger
            .append("alice", "login", "", None, "success")
            .unwrap();
        let head = ledger
            .append("alice", "logout", "", None, "success")
            .unwrap();
        assert!(matches!(
            ledger.append("alice", "blocked", "", None, "ok"),
            Err(AuditError::RetentionLimit { .. })
        ));
        let before = fs::read(ledger.path()).unwrap();
        let name = ledger
            .rotate("erin".into(), "  end of shift  ", &head.hash)
            .unwrap();
        let archive = dir.path().join(ARCHIVES).join(&name);
        assert_eq!(fs::read(&archive).unwrap(), before);
        let next = AuditLedger::with_limits(dir.path(), 2, 4096);
        let records = next.read(10).unwrap();
        assert_eq!(records.len(), 1);
        let link = &records[0];
        assert_eq!(link.seq, 0);
        assert_eq!(link.actor, "erin");
        assert_eq!(link.action, "audit_rotate");
        assert_eq!(link.target, name);
        assert_eq!(
            link.value,
            Some(serde_json::json!({
                "previous_hash": head.hash, "previous_seq": head.seq, "reason": "end of shift"
            }))
        );
        let new_head = next.append("alice", "login", "", None, "success").unwrap();
        assert_eq!(new_head.seq, 1);
        assert_eq!(new_head.previous_hash, link.hash);
        let second = next.rotate("erin".into(), "next", &new_head.hash).unwrap();
        assert_ne!(second, name);
        assert_eq!(fs::read(archive).unwrap(), before);
    }

    #[test]
    fn rotation_refuses_invalid_or_unreviewed_records() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = AuditLedger::new(dir.path());
        let rotate = |reason: &str, hash: &str| ledger.rotate("erin".into(), reason, hash);
        assert!(matches!(rotate("today", ""), Err(AuditError::NoRecords)));
        let first = ledger
            .append("alice", "login", "", None, "success")
            .unwrap();
        for reason in ["  ", &"x".repeat(241)] {
            assert!(matches!(
                rotate(reason, &first.hash),
                Err(AuditError::InvalidReason)
            ));
        }
        let head = ledger
            .append("alice", "logout", "", None, "success")
            .unwrap();
        assert!(matches!(
            rotate("today", &first.hash),
            Err(AuditError::Changed)
        ));
        let bytes = fs::read_to_string(ledger.path())
            .unwrap()
            .replace("success", "failure");
        fs::write(ledger.path(), &bytes).unwrap();
        assert!(matches!(
            rotate("today", &head.hash),
            Err(AuditError::Corrupt { .. })
        ));
        assert_eq!(fs::read_to_string(ledger.path()).unwrap(), bytes);
        assert!(!dir.path().join(ARCHIVES).exists());
    }

    #[test]
    fn rotation_preserves_existing_records_on_quota_and_archive_errors() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = AuditLedger::new(dir.path());
        let head = ledger
            .append("alice", "login", "", None, "success")
            .unwrap();
        let bytes = fs::read(ledger.path()).unwrap();
        let tiny = AuditLedger::with_limits(dir.path(), 100, bytes.len() as u64);
        assert!(matches!(
            tiny.rotate("erin".into(), "today", &head.hash),
            Err(AuditError::RetentionLimit { .. })
        ));
        assert_eq!(fs::read(ledger.path()).unwrap(), bytes);
        fs::write(dir.path().join(ARCHIVES), "not a directory").unwrap();
        assert!(matches!(
            ledger.rotate("erin".into(), "today", &head.hash),
            Err(AuditError::Io(_))
        ));
        assert_eq!(fs::read(ledger.path()).unwrap(), bytes);
        assert_eq!(ledger.read(10).unwrap(), vec![head]);
    }

    #[test]
    fn a_writer_racing_a_rotation_is_never_lost() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = AuditLedger::new(dir.path());
        let head = ledger
            .append("alice", "login", "", None, "success")
            .unwrap();
        let other = AuditLedger::new(dir.path());
        let writer = std::thread::spawn(move || {
            other
                .append("alice", "logout", "", None, "success")
                .unwrap()
        });
        let result = ledger.rotate("erin".into(), "today", &head.hash);
        let written = writer.join().unwrap();
        let active = ledger.read(10).unwrap();
        assert_eq!(active.last(), Some(&written));
        match result {
            Ok(name) => {
                assert_eq!(active[0].target, name);
                assert_eq!(
                    active[0].value.as_ref().unwrap()["previous_hash"],
                    head.hash
                );
            }
            Err(AuditError::Changed) => assert_eq!(active[0], head),
            other => panic!("{other:?}"),
        }
    }
}
