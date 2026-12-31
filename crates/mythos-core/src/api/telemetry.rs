//! Server-Sent Events (SSE) telemetry stream with locked 100ms batch throttling.

use crate::api::state::ApiState;
use axum::extract::State;
use axum::response::sse::{Event, KeepAlive, Sse};
use mythos_pal::PlatformShm;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::convert::Infallible;
use std::time::Duration;
use tokio::sync::{broadcast, mpsc};
use tokio::time::interval;
use tokio_stream::wrappers::ReceiverStream;
use tokio_stream::Stream;

/// Tag update payload broadcast in 100ms batches.
///
/// # Wire shape (the HMI consumer is built against this, so it is a contract)
///
/// `value` carries the tag's **true** JSON type — `true`/`false` for BOOL, an integer for the
/// integer types, a number for the float types — and `type` names that type
/// (`"BOOL"`, `"INT"`, `"DINT"`, `"REAL"`, `"LREAL"`, `"UINT"`, `"UDINT"`, `"LINT"`, `"ULINT"`,
/// `"BYTE"`). A consumer must branch on `type` when it needs to know the type; it must not infer
/// one from the number's shape.
///
/// A tag whose slot carries no type code (`0`) or an unrecognised one is reported as
/// `type: "UNSPECIFIED"` with `value: null`. That is deliberate: the previous implementation read
/// every slot through `as_f64` regardless of type, so a DINT holding 42 surfaced as a denormal
/// (~1e-322) and looked like a broken instrument rather than an undeclared type. `null` plus an
/// explicit type is the honest representation of "the writer did not say what this is".
///
/// 64-bit integers are emitted as JSON numbers. `serde_json` preserves the full `i64`/`u64` range
/// in the wire text, but JavaScript clients lose precision above 2^53; a client that must be exact
/// for `LINT`/`ULINT` should parse with a BigInt-aware reader. This is stated rather than solved
/// here because the alternative (stringly-typed values) makes every consumer branch on `type`
/// before it can do arithmetic, which is worse for the common case.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TagValueUpdate {
    /// The tag's URI; a tag of another device of the plant is named with it,
    /// `edge1:Boiler.U1.p` ([`crate::remote`]).
    pub uri: String,
    /// Its slot on this node's tag bus. Absent for a tag of another device, which has none here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot_id: Option<u32>,
    /// Declared tag type name, or `"UNSPECIFIED"` when the slot carries no usable type code.
    #[serde(rename = "type")]
    pub type_name: Cow<'static, str>,
    /// The value, decoded according to the slot's declared type. `null` when unspecified.
    pub value: serde_json::Value,
    /// The quality **class**: `"GOOD"`, `"BAD"` or `"UNCERTAIN"`.
    ///
    /// Unchanged in meaning, and still present, so an existing consumer that only needs the class
    /// keeps working. It is not sufficient on its own: it collapses `BAD_COMM_FAILURE`,
    /// `BAD_SENSOR_FAILURE` and every other bad word into one value, so a faceplate reading only
    /// this cannot tell a dropped field link from a failed sensor.
    pub quality: String,
    /// The raw 16-bit quality word from the slot — the authoritative value.
    pub quality_code: u16,
    /// The specific quality state, named. `"BAD_COMM_FAILURE"`, `"UNCERTAIN_INITIAL_VALUE"`,
    /// `"GOOD"`, and so on; `"UNRECOGNIZED"` for a word this build does not name.
    ///
    /// This and [`Self::quality_code`] are what make TSK-801's quality-mapping criterion meetable
    /// from the UI at all. Before them the specific state was destroyed here, at the source, so no
    /// amount of frontend work could recover it — a slice sized as UI work would have been sized
    /// wrong. The name comes from `QualityCode::as_str`, the single code<->name mapping, so it
    /// cannot drift from `quality_code`.
    pub quality_name: Cow<'static, str>,
    pub timestamp_ns: u64,
}

/// The type a published STRING is answered with: a text, which the tag bus does not hold.
pub const TEXT_TYPE: &str = "TEXT";

/// A published STRING as a reading: its text as the value, `null` when there is none.
fn text_update(text: crate::runtimes::TextTag) -> TagValueUpdate {
    TagValueUpdate {
        uri: text.uri,
        slot_id: None,
        type_name: Cow::Borrowed(TEXT_TYPE),
        value: text
            .text
            .map_or(serde_json::Value::Null, serde_json::Value::String),
        quality: text.quality.class_str().to_string(),
        quality_code: text.quality.code(),
        quality_name: Cow::Borrowed(text.quality.as_str()),
        timestamp_ns: text.at_ns,
    }
}

/// Decode a slot value according to its declared `type_code`.
///
/// The code-to-type mapping lives in exactly one place: `TagDataType` in `mythos-shm`. This
/// function only translates the decoded value into JSON, so a new type added there cannot drift out
/// of step with the wire format here.
///
/// Returns the wire type name and the value. The type code is the *only* source of truth: reading
/// a slot with an accessor that does not match how it was written produces a meaningless number,
/// which is exactly the defect this replaces.
pub(crate) fn decode_slot_value(
    type_code: u16,
    value: &mythos_shm::TagValueRaw,
) -> (&'static str, serde_json::Value) {
    use mythos_shm::{DecodedValue, TagDataType};
    use serde_json::Value;

    let Some(data_type) = TagDataType::from_code(type_code) else {
        // No declared type (or an unrecognised one): report it as such rather than guessing f64 and
        // emitting a denormal, which is the defect this replaces.
        return ("UNSPECIFIED", Value::Null);
    };

    let decoded = match value.decode_as(data_type) {
        DecodedValue::Bool(v) => Value::Bool(v),
        DecodedValue::U8(v) => Value::from(v),
        DecodedValue::U16(v) => Value::from(v),
        DecodedValue::U32(v) => Value::from(v),
        DecodedValue::U64(v) => Value::from(v),
        DecodedValue::I16(v) => Value::from(v),
        DecodedValue::I32(v) => Value::from(v),
        DecodedValue::I64(v) => Value::from(v),
        DecodedValue::F32(v) => Value::from(v),
        DecodedValue::F64(v) => Value::from(v),
    };
    (data_type.as_str(), decoded)
}

/// 100ms batched telemetry payload envelope.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct TelemetryBatch {
    pub timestamp_ms: u64,
    pub batch_window_ms: u32,
    pub updates: Vec<TagValueUpdate>,
}

/// GET /api/v1/telemetry/stream
///
/// Dispatches SSE events throttled to 100ms (10 Hz) batch intervals, and relays HMI
/// definition-change notifications (e.g. `FACEPLATE_PROPAGATED`) on the same stream so an
/// open operator station refreshes without reloading and without a second connection.
pub async fn telemetry_stream_handler<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    identity: Option<axum::Extension<crate::auth::Identity>>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>> + Send + 'static> {
    // A relay task owns the tick and the broadcast receiver: the SSE response body is a
    // single stream, and both sources must feed it.
    let (tx, rx) = mpsc::channel::<Result<Event, Infallible>>(64);
    let mut hmi_events = state.hmi_events.subscribe();
    let peer = identity
        .as_ref()
        .and_then(|i| i.via.strip_prefix("pairing:"))
        .map(str::to_owned);
    let grant = peer
        .as_ref()
        .and_then(|id| state.pairings.as_ref()?.peer(id));

    tokio::spawn(async move {
        let mut tick_interval = interval(Duration::from_millis(100));
        loop {
            tokio::select! {
                _ = tick_interval.tick() => {
                    // A long-lived stream must end when its original pairing is revoked.
                    if let Some(id) = &peer {
                        let current = state.pairings.as_ref().and_then(|p|p.peer(id));
                        if grant.is_none() || current.as_ref().map(|p|&p.token_from_it_sha256) !=
                            grant.as_ref().map(|p|&p.token_from_it_sha256) {
                            break;
                        }
                    }
                    let event = build_telemetry_event(&state, peer.as_deref()).await;
                    if tx.send(event).await.is_err() {
                        // Every browser closed the stream; stop working for it.
                        break;
                    }
                }
                received = hmi_events.recv() => {
                    match received {
                        Ok(hmi) => {
                            let data = serde_json::to_string(&hmi.data)
                                .unwrap_or_else(|_| "{}".to_string());
                            let event = Event::default().event(hmi.event.as_str()).data(data);
                            if tx.send(Ok(event)).await.is_err() {
                                break;
                            }
                        }
                        // A lagging subscriber missed notifications but the stream is alive;
                        // dropping the gap is better than closing a live operator station.
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    });

    Sse::new(ReceiverStream::new(rx))
        .keep_alive(KeepAlive::default().interval(Duration::from_secs(15)))
}

async fn for_peer<S: PlatformShm>(state: &ApiState<S>, batch: &mut TelemetryBatch, id: &str) {
    let Some(policies) = super::symbols::active_policies(state) else {
        batch.updates.clear();
        return;
    };
    let catalog = state.tag_catalog.read().await;
    batch.updates.retain(|u| {
        mythos_module::symbols::allows(&policies, &u.uri, Some(id))
            && (u.type_name == TEXT_TYPE
                || catalog
                    .get_by_uri(&u.uri)
                    .is_some_and(|t| t.access_mode != crate::tag::AccessMode::WriteOnly))
    });
}

/// Build one `tag_update` event from the current SHM snapshot.
async fn build_telemetry_event<S: PlatformShm + 'static>(
    state: &ApiState<S>,
    peer: Option<&str>,
) -> Result<Event, Infallible> {
    let mut batch = snapshot_batch(state).await;
    if let Some(id) = peer {
        for_peer(state, &mut batch, id).await;
    }
    let json_data = serde_json::to_string(&batch).unwrap_or_else(|_| "{}".to_string());
    Ok(Event::default().event("tag_update").data(json_data))
}

/// Every registered tag's current value and quality, read from the tag bus now.
pub(crate) async fn snapshot_batch<S: PlatformShm + 'static>(
    state: &ApiState<S>,
) -> TelemetryBatch {
    let catalog_lock = state.tag_catalog.read().await;
    let tags: Vec<crate::tag::TagMetadata> = catalog_lock.iter().cloned().collect();
    drop(catalog_lock);

    let mut updates = Vec::new();

    if let Some(shm_reader_arc) = &state.shm_reader {
        let mut reader = shm_reader_arc.write().await;
        // Advance read snapshot
        let _ = reader.update();

        for tag_meta in tags {
            if let Ok(slot) = reader.read_tag(tag_meta.slot_id as usize) {
                // Report the specific quality as well as its class. The class alone is what the
                // stream used to carry, and it is lossy in exactly the place that matters: a
                // comm failure and a sensor failure are both "BAD" and mean different things to
                // an operator looking at a faceplate. `class_str` and `as_str` both derive from
                // the same `QualityCode`, so the two fields cannot disagree.
                let (type_name, value) = decode_slot_value(slot.type_code, &slot.value);
                updates.push(TagValueUpdate {
                    uri: tag_meta.uri.clone(),
                    slot_id: Some(tag_meta.slot_id),
                    type_name: Cow::Borrowed(type_name),
                    value,
                    quality: slot.quality.class_str().to_string(),
                    quality_code: slot.quality.code(),
                    quality_name: Cow::Borrowed(slot.quality.as_str()),
                    timestamp_ns: slot.timestamp_ns,
                });
            }
        }
    }

    // The published STRINGs of the loaded runtimes: texts kept beside the tag bus, which holds
    // none. Each has a quality and a time as a tag has, and no slot.
    if let Some(io) = &state.io_manager {
        updates.extend(io.runtimes().texts().into_iter().map(text_update));
    }

    // The tags of the plant's other devices, named with the device; not current while their
    // link is down.
    if let Some(remote) = &state.remote {
        let devices = remote.devices(|| crate::remote::devices_of_running_plant(state));
        updates.extend(remote.updates(&devices));
    }

    // Physical field tags are evaluated by the scanner-owned alarm sink. Evaluating them here
    // would replay every sample once per browser and could create duplicate transitions. Runtime
    // text tags have no scanner slot yet, so they retain this host observation path until their
    // publisher gains the same source-owned sink.
    for update in &updates {
        if update.slot_id.is_none() {
            let _ = state.alarms.observe(
                &update.uri,
                update.quality_name.as_ref(),
                crate::alarms::numeric_value(&update.value),
                update.timestamp_ns,
            );
        }
    }

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;

    TelemetryBatch {
        timestamp_ms: now_ms,
        batch_window_ms: 100,
        updates,
    }
}

#[derive(Debug, serde::Deserialize)]
pub struct ValuesQuery {
    /// Only tags whose URI starts with this.
    prefix: Option<String>,
}

/// `GET /api/v1/tags/values` — every tag's value and quality as of now, in the stream's shape.
///
/// The same reading the telemetry stream sends every 100 ms, once, for a client that wants an
/// answer rather than a subscription.
pub async fn tag_values_handler<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    identity: Option<axum::Extension<crate::auth::Identity>>,
    axum::extract::Query(query): axum::extract::Query<ValuesQuery>,
) -> axum::Json<TelemetryBatch> {
    let mut batch = snapshot_batch(&state).await;
    if let Some(peer) = identity
        .as_ref()
        .and_then(|i| i.via.strip_prefix("pairing:"))
    {
        for_peer(&state, &mut batch, peer).await;
    }
    if let Some(prefix) = &query.prefix {
        batch.updates.retain(|u| u.uri.starts_with(prefix.as_str()));
    }
    batch.updates.sort_by(|a, b| a.uri.cmp(&b.uri));
    axum::Json(batch)
}
