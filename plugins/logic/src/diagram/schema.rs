//! Tool input descriptions for the operations accepted by the diagram editor.
use serde_json::{json, Value};

pub(crate) fn schema() -> Value {
    let string = json!({"type": "string", "minLength": 1});
    let name = json!({"type": "string", "pattern": "^[a-zA-Z][a-zA-Z0-9_]{0,63}$"});
    let id = json!({"type": "integer", "minimum": 0, "maximum": u32::MAX});
    let contact = json!({
        "type": "object", "additionalProperties": false, "required": ["name"],
        "properties": {"name": string, "negated": {"type": "boolean"}}
    });
    let call = json!({
        "type": "object", "additionalProperties": false,
        "description": "One FC or FB after the paths. Declare the FB instance as local first. For TON use IN, Q, inputs {PT: 'T#2s'} and outputs ['ET'].",
        "required": ["name", "power_in", "power_out"],
        "properties": {
            "name": string, "instance": name, "power_in": name, "power_out": name,
            "inputs": {"type": "object", "additionalProperties": string},
            "outputs": {"type": "array", "items": name}
        }
    });
    let leg = json!({
        "type": "object", "additionalProperties": false, "required": ["name", "enter", "exit"],
        "properties": {"name": name, "enter": string, "exit": string, "action": string}
    });
    let operations = json!([
        {
            "type": "object", "additionalProperties": false, "required": ["op", "scope", "name", "type"],
            "properties": {
                "op": {"const": "declare"}, "name": name, "type": string,
                "scope": {"enum": ["input", "output", "local"]}
            }
        },
        {
            "type": "object", "additionalProperties": false, "required": ["op", "first", "last", "contact"],
            "description": "Add one parallel contact around series contacts by local ID. Rejoin before a contact or coil.",
            "properties": {"op": {"const": "parallel"}, "first": id, "last": id, "contact": contact}
        },
        {
            "type": "object", "additionalProperties": false, "required": ["op", "paths", "coil"],
            "properties": {
                "op": {"const": "rung"}, "coil": string, "call": call,
                "paths": {
                    "type": "array", "minItems": 1, "maxItems": 12,
                    "description": "Parallel paths. Each path is a series of contacts.",
                    "items": {"type": "array", "minItems": 1, "maxItems": 32, "items": contact}
                }
            }
        },
        {
            "type": "object", "additionalProperties": false, "required": ["op", "after", "name", "condition"],
            "properties": {"op": {"const": "step"}, "after": name, "name": name, "condition": string, "action": string}
        },
        {
            "type": "object", "additionalProperties": false, "required": ["op", "after", "mode", "paths", "join"],
            "properties": {
                "op": {"const": "fork"}, "after": name, "join": name,
                "mode": {"enum": ["alternative", "simultaneous"]},
                "paths": {
                    "type": "array", "minItems": 2, "maxItems": 8, "items": leg,
                    "description": "For simultaneous paths repeat the same enter and exit expressions."
                }
            }
        },
        {
            "type": "object", "additionalProperties": false, "required": ["op", "local_id", "text"],
            "properties": {
                "op": {"const": "set"}, "local_id": id,
                "pin": {"type": "string", "description": "For a block only, the unwired input to change, such as PT."},
                "text": {"type": "string", "description": "New operand, pin expression or inline ST of an action or transition."}
            }
        }
    ]);
    json!({
        "type": "object", "additionalProperties": false, "required": ["revision", "operations"],
        "properties": {
            "revision": {"type": "string", "description": "Source revision from get_logic_diagram."},
            "apply": {"type": "string", "description": "Omit for preview. Repeat the exact operations with the preview token to save offline."},
            "operations": {"type": "array", "minItems": 1, "maxItems": 32, "items": {"oneOf": operations}}
        }
    })
}
