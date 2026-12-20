//! Host adapter for the allocation-free HMI runtime core.
//!
//! The HMI module owns released JSON canvases, while
//! [`mythos_hmi_runtime_core::Runtime`] owns the small state machine that can also run on an
//! embedded target. This adapter is deliberately only a binding boundary. It resolves the tag
//! URI through a host-owned catalog, copies samples into the portable state, and returns intents
//! for the host to authorize and execute. It never writes a tag itself.

use serde_json::Value as JsonValue;
use thiserror::Error;

use mythos_hmi_runtime_core::Runtime;
pub use mythos_hmi_runtime_core::{Intent, Quality, Value, WidgetState};

/// A tag descriptor returned by the host's tag catalog.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TagBinding {
    pub tag_id: u32,
    pub writable: bool,
}

/// A resolved I/O field in a released canvas.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeBinding {
    pub element_id: String,
    pub tag_uri: String,
    pub tag_id: u32,
    pub writable: bool,
    pub widget_index: usize,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum BindingError {
    #[error("canvas must be an object containing a components array")]
    InvalidCanvas,
    #[error("component {index} must have a non-empty string id")]
    InvalidElementId { index: usize },
    #[error("component {index} has an invalid io_field tag")]
    InvalidTag { index: usize },
    #[error("io_field element id '{element_id}' appears more than once")]
    DuplicateElementId { element_id: String },
    #[error("tag URI '{tag_uri}' for element '{element_id}' is not registered")]
    UnresolvedTag { element_id: String, tag_uri: String },
    #[error("canvas has more than the runtime capacity of {capacity} bound I/O fields")]
    CapacityExceeded { capacity: usize },
}

/// A host-side runtime with a fixed maximum number of bound widgets.
pub struct HostRuntime<const WIDGETS: usize> {
    runtime: Runtime<WIDGETS>,
    bindings: [Option<RuntimeBinding>; WIDGETS],
}

impl<const WIDGETS: usize> HostRuntime<WIDGETS> {
    /// Bind every non-empty `io_field.tag` in a released canvas.
    ///
    /// The resolver is the only source of numeric tag IDs. An unknown URI fails the whole bind,
    /// which prevents a partly trusted screen from acquiring an invented write target. Empty
    /// tags remain unbound in the renderer and consume no portable widget slot.
    pub fn from_canvas<F>(canvas: &JsonValue, mut resolve: F) -> Result<Self, BindingError>
    where
        F: FnMut(&str) -> Option<TagBinding>,
    {
        let components = canvas
            .as_object()
            .and_then(|canvas| canvas.get("components"))
            .and_then(JsonValue::as_array)
            .ok_or(BindingError::InvalidCanvas)?;

        let mut runtime = Runtime::new();
        let mut bindings: [Option<RuntimeBinding>; WIDGETS] = [const { None }; WIDGETS];
        let mut next_slot = 0usize;

        for (index, component) in components.iter().enumerate() {
            let Some(component) = component.as_object() else {
                continue;
            };
            if component.get("type").and_then(JsonValue::as_str) != Some("io_field") {
                continue;
            }

            let element_id = component
                .get("id")
                .and_then(JsonValue::as_str)
                .filter(|id| !id.is_empty())
                .ok_or(BindingError::InvalidElementId { index })?;
            let tag_uri = component
                .get("tag")
                .ok_or(BindingError::InvalidTag { index })?
                .as_str()
                .ok_or(BindingError::InvalidTag { index })?;
            if components[..index].iter().any(|previous| {
                previous
                    .as_object()
                    .and_then(|previous| previous.get("type"))
                    .and_then(JsonValue::as_str)
                    == Some("io_field")
                    && previous
                        .as_object()
                        .and_then(|previous| previous.get("id"))
                        .and_then(JsonValue::as_str)
                        == Some(element_id)
            }) {
                return Err(BindingError::DuplicateElementId {
                    element_id: element_id.to_owned(),
                });
            }
            if tag_uri.is_empty() {
                continue;
            }
            let descriptor = resolve(tag_uri).ok_or_else(|| BindingError::UnresolvedTag {
                element_id: element_id.to_owned(),
                tag_uri: tag_uri.to_owned(),
            })?;
            if next_slot >= WIDGETS {
                return Err(BindingError::CapacityExceeded { capacity: WIDGETS });
            }

            let binding = RuntimeBinding {
                element_id: element_id.to_owned(),
                tag_uri: tag_uri.to_owned(),
                tag_id: descriptor.tag_id,
                writable: descriptor.writable,
                widget_index: next_slot,
            };
            runtime.bind(next_slot, descriptor.tag_id, descriptor.writable);
            bindings[next_slot] = Some(binding);
            next_slot += 1;
        }

        Ok(Self { runtime, bindings })
    }

    pub fn widget(&self, index: usize) -> Option<WidgetState> {
        self.runtime.widget(index)
    }

    pub fn binding(&self, element_id: &str) -> Option<&RuntimeBinding> {
        self.bindings
            .iter()
            .flatten()
            .find(|binding| binding.element_id == element_id)
    }

    pub fn sample(&mut self, tag_id: u32, value: Value, quality: Quality) {
        self.runtime.sample(tag_id, value, quality);
    }

    /// Map the telemetry quality class and force state to the portable quality contract.
    /// Unknown values remain `Unknown` so a new host quality cannot be shown as trusted.
    pub fn map_quality(class: &str, _name: &str, forced: bool) -> Quality {
        if forced {
            return Quality::Forced;
        }
        match class {
            "GOOD" => Quality::Good,
            "UNCERTAIN" => Quality::Stale,
            "BAD" => Quality::Bad,
            _ => Quality::Unknown,
        }
    }

    /// Request a write for a screen element. The returned intent still needs host authorization.
    pub fn request_write(&mut self, element_id: &str, value: Value) -> bool {
        let Some(tag_id) = self.binding(element_id).map(|binding| binding.tag_id) else {
            return false;
        };
        self.runtime.request_write(tag_id, value)
    }

    pub fn take_intent(&mut self) -> Option<Intent> {
        self.runtime.take_intent()
    }
}

#[derive(serde::Deserialize)]
struct Proposal {
    screen_id: String,
    element_id: String,
    uri: String,
    sample: JsonValue,
    quality: String,
    value: JsonValue,
}

fn scalar(value: &JsonValue) -> Option<Value> {
    value
        .as_bool()
        .map(Value::Bool)
        .or_else(|| value.as_i64().map(Value::I64))
        .or_else(|| value.as_u64().map(Value::U64))
        .or_else(|| value.as_f64().map(Value::F64))
}

/// A preview has no authority to dispatch. A real write always comes back through the
/// controller, which supplies its own current sample and checks the returned target and value.
pub(crate) fn prepare_write(
    call: &mythos_module::protocol::HttpCall,
    data: &std::path::Path,
) -> Result<JsonValue, (u16, JsonValue)> {
    use crate::{error, screens};
    let ask: Proposal = crate::body(call)?;
    let screens = screens::read(data, screens::Stage::Active).map_err(crate::refused)?;
    let mut matched = screens.iter().filter(|screen| screen.id == ask.screen_id);
    let screen = matched
        .next()
        .ok_or_else(|| error(409, "screen is not released"))?;
    if matched.next().is_some() {
        return Err(error(409, "ambiguous released screen id"));
    }

    // Mirror the renderer's box and io_field requirements. A partial component that
    // the workbench keeps as an unknown element cannot authorize a write.
    let mut fields = screen.canvas_data["components"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|field| field["id"] == ask.element_id);
    let renderable = fields.next().is_some_and(|field| {
        field["type"] == "io_field"
            && field["label"].is_string()
            && field["unit"].is_string()
            && ["x", "y"].iter().all(|key| field[*key].is_number())
            && ["width", "height"]
                .iter()
                .all(|key| field[*key].as_f64().is_some_and(|n| n > 0.0))
    });
    if !renderable || fields.next().is_some() {
        return Err(error(
            409,
            "released screen has no unique renderable field with this id",
        ));
    }

    // IDs are local to this invocation. Only canonical URIs cross the service boundary.
    let tags = call
        .tags
        .as_ref()
        .ok_or_else(|| error(503, "missing tag catalog"))?;
    let ids: std::collections::HashMap<_, _> = tags
        .iter()
        .enumerate()
        .map(|(i, uri)| (uri.as_str(), i as u32))
        .collect();
    let mut runtime = HostRuntime::<128>::from_canvas(&screen.canvas_data, |uri| {
        Some(TagBinding {
            tag_id: *ids.get(uri)?,
            writable: uri == ask.uri,
        })
    })
    .map_err(|e| error(409, e))?;
    let tag_id = runtime
        .binding(&ask.element_id)
        .filter(|binding| binding.tag_uri == ask.uri && binding.writable)
        .ok_or_else(|| error(409, "released field does not bind this tag"))?
        .tag_id;
    let (Some(sample), Some(value)) = (scalar(&ask.sample), scalar(&ask.value)) else {
        return Err(error(422, "a numeric or boolean value is required"));
    };
    if ask.sample.is_boolean() != ask.value.is_boolean() {
        return Err(error(422, "value does not match the sample type"));
    }
    let quality = HostRuntime::<128>::map_quality(&ask.quality, &ask.quality, false);
    runtime.sample(tag_id, sample, quality);
    if !runtime.request_write(&ask.element_id, value)
        || runtime.take_intent() != Some(Intent::Write { tag_id, value })
    {
        return Err(error(409, "portable HMI runtime refused this write"));
    }
    Ok(serde_json::json!({
        "screen_id": ask.screen_id, "element_id": ask.element_id,
        "uri": ask.uri, "value": ask.value
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn canvas() -> JsonValue {
        json!({
            "components": [
                {"id": "title", "type": "text"},
                {"id": "temperature", "type": "io_field", "tag": "plant/boiler/temp", "label": "Temp", "unit": "C"},
                {"id": "unbound", "type": "io_field", "tag": "", "label": "Spare", "unit": ""}
            ]
        })
    }

    #[test]
    fn released_canvas_binds_only_resolved_io_fields() {
        let runtime = HostRuntime::<2>::from_canvas(&canvas(), |uri| {
            (uri == "plant/boiler/temp").then_some(TagBinding {
                tag_id: 7,
                writable: true,
            })
        })
        .unwrap();
        assert_eq!(runtime.binding("temperature").unwrap().tag_id, 7);
        assert!(runtime.binding("unbound").is_none());
        assert_eq!(runtime.widget(0).unwrap().tag_id, 7);
    }

    #[test]
    fn unknown_uri_is_rejected_without_inventing_a_target() {
        let error = match HostRuntime::<2>::from_canvas(&canvas(), |_| None) {
            Ok(_) => panic!("unknown URI must be rejected"),
            Err(error) => error,
        };
        assert_eq!(
            error,
            BindingError::UnresolvedTag {
                element_id: "temperature".into(),
                tag_uri: "plant/boiler/temp".into()
            }
        );
    }

    #[test]
    fn quality_and_write_guard_are_shared_with_portable_core() {
        let mut runtime = HostRuntime::<1>::from_canvas(&canvas(), |uri| {
            (uri == "plant/boiler/temp").then_some(TagBinding {
                tag_id: 7,
                writable: true,
            })
        })
        .unwrap();
        assert!(!runtime.request_write("temperature", Value::I32(90)));
        runtime.sample(
            7,
            Value::I32(80),
            HostRuntime::<1>::map_quality("GOOD", "GOOD", false),
        );
        assert!(runtime.request_write("temperature", Value::I32(90)));
        assert_eq!(
            runtime.take_intent(),
            Some(Intent::Write {
                tag_id: 7,
                value: Value::I32(90)
            })
        );
        assert_eq!(
            HostRuntime::<1>::map_quality("UNKNOWN", "NEW_CODE", false),
            Quality::Unknown
        );
        assert_eq!(
            HostRuntime::<1>::map_quality("GOOD", "GOOD", true),
            Quality::Forced
        );
    }

    #[test]
    fn binding_capacity_is_explicit() {
        let canvas = json!({"components": [
            {"id": "one", "type": "io_field", "tag": "one"},
            {"id": "two", "type": "io_field", "tag": "two"}
        ]});
        let error = match HostRuntime::<1>::from_canvas(&canvas, |uri| {
            Some(TagBinding {
                tag_id: uri.len() as u32,
                writable: false,
            })
        }) {
            Ok(_) => panic!("capacity must be enforced"),
            Err(error) => error,
        };
        assert_eq!(error, BindingError::CapacityExceeded { capacity: 1 });
    }

    #[test]
    fn malformed_and_duplicate_fields_are_refused() {
        let malformed = json!({"components": [{"id": "bad", "type": "io_field", "tag": 7}]});
        let malformed_error = match HostRuntime::<1>::from_canvas(&malformed, |_| None) {
            Ok(_) => panic!("malformed tag must be rejected"),
            Err(error) => error,
        };
        assert_eq!(malformed_error, BindingError::InvalidTag { index: 0 });

        let duplicate = json!({"components": [
            {"id": "same", "type": "io_field", "tag": "one"},
            {"id": "same", "type": "io_field", "tag": "two"}
        ]});
        let duplicate_error = match HostRuntime::<2>::from_canvas(&duplicate, |_| {
            Some(TagBinding {
                tag_id: 1,
                writable: false,
            })
        }) {
            Ok(_) => panic!("duplicate element IDs must be rejected"),
            Err(error) => error,
        };
        assert_eq!(
            duplicate_error,
            BindingError::DuplicateElementId {
                element_id: "same".into()
            }
        );
    }
}
