//! Bounded durable historian samples.
//!
//! The store is an append-only binary journal with a fixed framing header and CRC32. A process
//! crash can leave only the final frame incomplete or with a bad CRC. Recovery truncates that
//! trailing frame while preserving every complete frame before it. The first invalid frame is
//! treated as the recovery tail because a corrupt length makes later frame boundaries unknown.
//!
//! Samples are deliberately independent from the tag bus and scanner. The scanner owns admission
//! and backpressure, then calls [`HistorianStore::append`] with the exact timestamp, quality and
//! value it published. The store never invents a value when a caller did not provide one.

use crc32fast::Hasher;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use thiserror::Error;

const MAGIC: u32 = 0x4D59_4853; // "MYHS"
const HEADER_BYTES: usize = 4 + 2 + 4 + 8 + 8 + 2 + 2 + 4 + 4;
const DEFAULT_MAX_BYTES: u64 = 16 * 1024 * 1024;
const DEFAULT_MAX_RECORDS: usize = 100_000;
const MAX_QUERY: usize = 10_000;
const MAX_URI_BYTES: usize = 4096;
const MAX_TYPE_BYTES: usize = 128;
const MAX_VALUE_BYTES: usize = 1024 * 1024;
const MAX_RECORD_BYTES: usize = HEADER_BYTES + MAX_URI_BYTES + MAX_TYPE_BYTES + MAX_VALUE_BYTES;

/// A timestamped process sample. The value is `None` when the quality says no value was available.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct HistorianSample {
    pub seq: u64,
    pub timestamp_ns: u64,
    pub uri: String,
    pub type_name: String,
    pub quality_code: u16,
    pub value: Option<Value>,
}

impl HistorianSample {
    pub fn new(
        timestamp_ns: u64,
        uri: impl Into<String>,
        type_name: impl Into<String>,
        quality_code: u16,
        value: Option<Value>,
    ) -> Self {
        Self {
            seq: 0,
            timestamp_ns,
            uri: uri.into(),
            type_name: type_name.into(),
            quality_code,
            value,
        }
    }
}

/// Query window for historian samples. Results are chronological and capped to the newest limit.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HistorianQuery {
    pub uri: Option<String>,
    pub from_ns: Option<u64>,
    pub to_ns: Option<u64>,
    pub limit: usize,
}

#[derive(Debug, Error)]
pub enum HistorianError {
    #[error("historian storage I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("historian value JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("historian record at byte {offset} is corrupt: {reason}")]
    Corrupt { offset: u64, reason: String },
    #[error("historian record is too large ({actual} bytes, maximum {maximum})")]
    RecordTooLarge { actual: usize, maximum: usize },
    #[error("historian sequence is exhausted")]
    SequenceExhausted,
    #[error("historian URI is too long ({actual} bytes, maximum {maximum})")]
    UriTooLong { actual: usize, maximum: usize },
    #[error("historian type name is too long ({actual} bytes, maximum {maximum})")]
    TypeTooLong { actual: usize, maximum: usize },
}

/// Bounded append-only sample store.
#[derive(Debug)]
pub struct HistorianStore {
    path: PathBuf,
    max_bytes: u64,
    max_records: usize,
    lock: Mutex<()>,
}

/// Runtime admission counters. These make queue overflow and storage failures visible instead
/// of silently dropping history.
#[derive(Debug, Default)]
pub struct HistorianRuntimeStatus {
    pub accepted: AtomicU64,
    pub dropped: AtomicU64,
    pub write_errors: AtomicU64,
}

impl Serialize for HistorianRuntimeStatus {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let (accepted, dropped, write_errors) = self.snapshot();
        (accepted, dropped, write_errors).serialize(serializer)
    }
}

impl HistorianRuntimeStatus {
    pub fn snapshot(&self) -> (u64, u64, u64) {
        (
            self.accepted.load(Ordering::Relaxed),
            self.dropped.load(Ordering::Relaxed),
            self.write_errors.load(Ordering::Relaxed),
        )
    }
}

/// A non-blocking handoff from the scanner to the historian writer task.
#[derive(Clone, Debug)]
pub struct HistorianSink {
    tx: tokio::sync::mpsc::Sender<Vec<HistorianSample>>,
    pub status: Arc<HistorianRuntimeStatus>,
}

impl HistorianSink {
    pub fn spawn(path: impl AsRef<Path>, capacity: usize) -> (Self, tokio::task::JoinHandle<()>) {
        let (tx, mut rx) = tokio::sync::mpsc::channel(capacity.max(1));
        let status = Arc::new(HistorianRuntimeStatus::default());
        let writer_status = Arc::clone(&status);
        let path = path.as_ref().to_path_buf();
        let task = tokio::spawn(async move {
            let store = HistorianStore::new(path);
            while let Some(batch) = rx.recv().await {
                for sample in batch {
                    match store.append_sample(sample) {
                        Ok(_) => {
                            writer_status.accepted.fetch_add(1, Ordering::Relaxed);
                        }
                        Err(error) => {
                            writer_status.write_errors.fetch_add(1, Ordering::Relaxed);
                            tracing::error!(target: "mythos::historian", "history sample was not persisted: {error}");
                        }
                    }
                }
            }
        });
        (Self { tx, status }, task)
    }

    pub fn try_submit(&self, batch: Vec<HistorianSample>) {
        if batch.is_empty() {
            return;
        }
        if self.tx.try_send(batch).is_err() {
            self.status.dropped.fetch_add(1, Ordering::Relaxed);
        }
    }
}

impl HistorianStore {
    /// Append one already-admitted scanner sample. This alias makes the source boundary explicit.
    pub fn append_sample(
        &self,
        sample: HistorianSample,
    ) -> Result<HistorianSample, HistorianError> {
        self.append(sample)
    }
}

impl HistorianStore {
    /// Create a store using conservative defaults suitable for a controller system directory.
    pub fn new(path: impl AsRef<Path>) -> Self {
        Self::with_limits(path, DEFAULT_MAX_BYTES, DEFAULT_MAX_RECORDS)
    }

    /// Create a store with byte and record retention quotas.
    pub fn with_limits(path: impl AsRef<Path>, max_bytes: u64, max_records: usize) -> Self {
        Self {
            path: path.as_ref().to_path_buf(),
            max_bytes: max_bytes.max(HEADER_BYTES as u64 + 1),
            max_records: max_records.max(1),
            lock: Mutex::new(()),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn max_bytes(&self) -> u64 {
        self.max_bytes
    }

    pub fn max_records(&self) -> usize {
        self.max_records
    }

    /// Append a sample, syncing the frame before returning. Sequence assignment is serialized
    /// across independent processes by an OS file lock.
    pub fn append(&self, mut sample: HistorianSample) -> Result<HistorianSample, HistorianError> {
        validate_sample(&sample)?;
        let _guard = self.lock.lock().expect("historian lock poisoned");
        let mut file = self.open_locked()?;
        let mut records = scan_locked(&mut file)?;
        let seq = records
            .last()
            .map(|record| {
                record
                    .seq
                    .checked_add(1)
                    .ok_or(HistorianError::SequenceExhausted)
            })
            .transpose()?
            .unwrap_or(0);
        sample.seq = seq;
        let frame = encode_frame(&sample)?;
        if frame.len() as u64 > self.max_bytes {
            return Err(HistorianError::RecordTooLarge {
                actual: frame.len(),
                maximum: self.max_bytes as usize,
            });
        }
        records.push(sample.clone());
        let must_compact = records.len() > self.max_records
            || file.metadata()?.len().saturating_add(frame.len() as u64) > self.max_bytes;
        if must_compact {
            let mut kept = Vec::new();
            let mut bytes = 0u64;
            // Retain the newest complete records that fit with the new sample. The new sample is
            // always retained, even when all older history must be evicted.
            for record in records.iter().rev() {
                let encoded = encode_frame(record)?;
                if kept.len() >= self.max_records
                    || bytes.saturating_add(encoded.len() as u64) > self.max_bytes
                {
                    continue;
                }
                bytes += encoded.len() as u64;
                kept.push(record.clone());
            }
            kept.reverse();
            rewrite_locked(&mut file, &kept)?;
        } else {
            file.seek(SeekFrom::End(0))?;
            file.write_all(&frame)?;
            file.sync_data()?;
        }
        Ok(sample)
    }

    /// Return chronological samples matching the query, capped to its newest `limit` records.
    pub fn query(&self, query: &HistorianQuery) -> Result<Vec<HistorianSample>, HistorianError> {
        let _guard = self.lock.lock().expect("historian lock poisoned");
        let mut file = self.open_locked()?;
        let records = scan_locked(&mut file)?;
        let limit = query.limit.clamp(1, MAX_QUERY);
        let mut matches = records
            .into_iter()
            .filter(|sample| {
                query.uri.as_ref().is_none_or(|uri| &sample.uri == uri)
                    && query.from_ns.is_none_or(|from| sample.timestamp_ns >= from)
                    && query.to_ns.is_none_or(|to| sample.timestamp_ns <= to)
            })
            .collect::<Vec<_>>();
        if matches.len() > limit {
            matches.drain(..matches.len() - limit);
        }
        Ok(matches)
    }

    pub fn recent(&self, limit: usize) -> Result<Vec<HistorianSample>, HistorianError> {
        self.query(&HistorianQuery {
            limit,
            ..HistorianQuery::default()
        })
    }

    fn open_locked(&self) -> Result<File, HistorianError> {
        if let Some(parent) = self.path.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent)?;
        }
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

fn validate_sample(sample: &HistorianSample) -> Result<(), HistorianError> {
    let uri_len = sample.uri.len();
    if uri_len > MAX_URI_BYTES {
        return Err(HistorianError::UriTooLong {
            actual: uri_len,
            maximum: MAX_URI_BYTES,
        });
    }
    let type_len = sample.type_name.len();
    if type_len > MAX_TYPE_BYTES {
        return Err(HistorianError::TypeTooLong {
            actual: type_len,
            maximum: MAX_TYPE_BYTES,
        });
    }
    Ok(())
}

fn encode_frame(sample: &HistorianSample) -> Result<Vec<u8>, HistorianError> {
    validate_sample(sample)?;
    let value = match &sample.value {
        Some(value) => serde_json::to_vec(value)?,
        None => Vec::new(),
    };
    if value.len() > MAX_VALUE_BYTES {
        return Err(HistorianError::RecordTooLarge {
            actual: HEADER_BYTES + sample.uri.len() + sample.type_name.len() + value.len(),
            maximum: MAX_RECORD_BYTES,
        });
    }
    let uri = sample.uri.as_bytes();
    let ty = sample.type_name.as_bytes();
    let body_len = 8 + 8 + 2 + 2 + 4 + 4 + ty.len() + uri.len() + value.len();
    let total = 4 + 4 + body_len;
    if total > MAX_RECORD_BYTES {
        return Err(HistorianError::RecordTooLarge {
            actual: total,
            maximum: MAX_RECORD_BYTES,
        });
    }
    let mut body = Vec::with_capacity(body_len);
    body.extend_from_slice(&sample.seq.to_le_bytes());
    body.extend_from_slice(&sample.timestamp_ns.to_le_bytes());
    body.extend_from_slice(&sample.quality_code.to_le_bytes());
    body.extend_from_slice(&(ty.len() as u16).to_le_bytes());
    body.extend_from_slice(&(uri.len() as u32).to_le_bytes());
    body.extend_from_slice(&(value.len() as u32).to_le_bytes());
    body.extend_from_slice(ty);
    body.extend_from_slice(uri);
    body.extend_from_slice(&value);
    let mut hasher = Hasher::new();
    hasher.update(&body);
    let crc = hasher.finalize();
    let mut frame = Vec::with_capacity(total);
    frame.extend_from_slice(&MAGIC.to_le_bytes());
    frame.extend_from_slice(&crc.to_le_bytes());
    frame.extend_from_slice(&body);
    Ok(frame)
}

fn scan_locked(file: &mut File) -> Result<Vec<HistorianSample>, HistorianError> {
    file.seek(SeekFrom::Start(0))?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    let mut records = Vec::new();
    let mut offset = 0usize;
    let mut previous_seq: Option<u64> = None;
    while offset < bytes.len() {
        let start = offset;
        let remaining = bytes.len() - offset;
        if remaining < 8 {
            truncate_tail(file, start)?;
            break;
        }
        let magic = u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap());
        let expected_crc = u32::from_le_bytes(bytes[offset + 4..offset + 8].try_into().unwrap());
        offset += 8;
        if magic != MAGIC {
            truncate_tail(file, start)?;
            break;
        }
        if bytes.len() - offset < 8 + 8 + 2 + 2 + 4 + 4 {
            truncate_tail(file, start)?;
            break;
        }
        let seq = u64::from_le_bytes(bytes[offset..offset + 8].try_into().unwrap());
        let timestamp_ns = u64::from_le_bytes(bytes[offset + 8..offset + 16].try_into().unwrap());
        let quality_code = u16::from_le_bytes(bytes[offset + 16..offset + 18].try_into().unwrap());
        let type_len =
            u16::from_le_bytes(bytes[offset + 18..offset + 20].try_into().unwrap()) as usize;
        let uri_len =
            u32::from_le_bytes(bytes[offset + 20..offset + 24].try_into().unwrap()) as usize;
        let value_len =
            u32::from_le_bytes(bytes[offset + 24..offset + 28].try_into().unwrap()) as usize;
        offset += 28;
        let payload_len = type_len
            .checked_add(uri_len)
            .and_then(|length| length.checked_add(value_len));
        let Some(payload_len) = payload_len else {
            truncate_tail(file, start)?;
            break;
        };
        if type_len > MAX_TYPE_BYTES
            || uri_len > MAX_URI_BYTES
            || value_len > MAX_VALUE_BYTES
            || payload_len > bytes.len().saturating_sub(offset)
        {
            truncate_tail(file, start)?;
            break;
        }
        let end = offset + payload_len;
        let body_start = start + 8;
        let mut hasher = Hasher::new();
        hasher.update(&bytes[body_start..end]);
        if hasher.finalize() != expected_crc {
            truncate_tail(file, start)?;
            break;
        }
        if let Some(previous) = previous_seq {
            let expected = previous
                .checked_add(1)
                .ok_or(HistorianError::SequenceExhausted)?;
            if seq != expected {
                return Err(HistorianError::Corrupt {
                    offset: start as u64,
                    reason: format!("expected sequence {expected}, found {seq}"),
                });
            }
        }
        let type_start = offset;
        let uri_start = type_start + type_len;
        let value_start = uri_start + uri_len;
        let type_name = String::from_utf8(bytes[type_start..uri_start].to_vec()).map_err(|_| {
            HistorianError::Corrupt {
                offset: start as u64,
                reason: "type name is not UTF-8".into(),
            }
        })?;
        let uri = String::from_utf8(bytes[uri_start..value_start].to_vec()).map_err(|_| {
            HistorianError::Corrupt {
                offset: start as u64,
                reason: "URI is not UTF-8".into(),
            }
        })?;
        let value = if value_len == 0 {
            None
        } else {
            Some(serde_json::from_slice(&bytes[value_start..end])?)
        };
        records.push(HistorianSample {
            seq,
            timestamp_ns,
            uri,
            type_name,
            quality_code,
            value,
        });
        previous_seq = Some(seq);
        offset = end;
    }
    Ok(records)
}

fn truncate_tail(file: &mut File, offset: usize) -> Result<(), HistorianError> {
    file.set_len(offset as u64)?;
    file.seek(SeekFrom::End(0))?;
    file.sync_data()?;
    Ok(())
}

fn rewrite_locked(file: &mut File, records: &[HistorianSample]) -> Result<(), HistorianError> {
    file.set_len(0)?;
    file.seek(SeekFrom::Start(0))?;
    for record in records {
        file.write_all(&encode_frame(record)?)?;
    }
    file.sync_data()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    fn sample(at: u64, value: i64) -> HistorianSample {
        HistorianSample::new(
            at,
            "external.BoilerRoom.PT101.pressure.pv",
            "DINT",
            0,
            Some(Value::from(value)),
        )
    }

    #[test]
    fn samples_round_trip_and_keep_sequence() {
        let dir = tempfile::tempdir().unwrap();
        let store = HistorianStore::new(dir.path().join("history.bin"));
        let first = store.append(sample(10, 41)).unwrap();
        let second = store.append(sample(20, 42)).unwrap();
        assert_eq!(first.seq, 0);
        assert_eq!(second.seq, 1);
        assert_eq!(
            HistorianStore::new(store.path()).recent(10).unwrap(),
            vec![first, second]
        );
    }

    #[test]
    fn trailing_partial_frame_is_recovered_before_append() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.bin");
        let store = HistorianStore::new(&path);
        let first = store.append(sample(10, 41)).unwrap();
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(&MAGIC.to_le_bytes()).unwrap();
        file.write_all(&[0u8; 3]).unwrap();
        drop(file);
        let second = HistorianStore::new(&path).append(sample(20, 42)).unwrap();
        assert_eq!(second.seq, first.seq + 1);
        assert_eq!(HistorianStore::new(&path).recent(10).unwrap().len(), 2);
    }

    #[test]
    fn crc_corrupt_tail_is_recovered() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.bin");
        let store = HistorianStore::new(&path);
        store.append(sample(10, 41)).unwrap();
        let mut frame = encode_frame(&sample(20, 42)).unwrap();
        frame[4] ^= 0xFF;
        OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(&frame)
            .unwrap();
        let second = HistorianStore::new(&path).append(sample(30, 43)).unwrap();
        assert_eq!(second.seq, 1);
    }

    #[test]
    fn quota_keeps_newest_records() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.bin");
        let first = encode_frame(&sample(0, 0)).unwrap();
        let store = HistorianStore::with_limits(&path, (first.len() * 2 + 4) as u64, 2);
        store.append(sample(0, 0)).unwrap();
        store.append(sample(1, 1)).unwrap();
        store.append(sample(2, 2)).unwrap();
        let records = store.recent(10).unwrap();
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].timestamp_ns, 1);
        assert_eq!(records[1].timestamp_ns, 2);
    }

    #[test]
    fn query_filters_and_caps_newest() {
        let dir = tempfile::tempdir().unwrap();
        let store = HistorianStore::new(dir.path().join("history.bin"));
        store.append(sample(1, 1)).unwrap();
        store.append(sample(2, 2)).unwrap();
        store
            .append(HistorianSample::new(
                3,
                "external.other",
                "BOOL",
                0,
                Some(Value::Bool(true)),
            ))
            .unwrap();
        let records = store
            .query(&HistorianQuery {
                uri: Some("external.BoilerRoom.PT101.pressure.pv".into()),
                from_ns: Some(2),
                to_ns: None,
                limit: 1,
            })
            .unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].timestamp_ns, 2);
    }

    #[test]
    fn independent_store_instances_serialize_sequences() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.bin");
        let mut workers = Vec::new();
        for i in 0..8u64 {
            let path = path.clone();
            workers.push(thread::spawn(move || {
                HistorianStore::new(path)
                    .append(sample(i, i as i64))
                    .unwrap();
            }));
        }
        for worker in workers {
            worker.join().unwrap();
        }
        let records = HistorianStore::new(&path).recent(100).unwrap();
        assert_eq!(records.len(), 8);
        assert!(records
            .iter()
            .enumerate()
            .all(|(i, record)| record.seq == i as u64));
    }
}
