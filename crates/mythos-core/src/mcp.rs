//! # Model Context Protocol endpoint
//!
//! `POST /mcp` serves the [Model Context Protocol](https://modelcontextprotocol.io) over its
//! Streamable HTTP transport, answering every request with a single JSON response. An AI agent
//! connected to it can do everything the workbench can: every route of the HTTP API is a tool.
//!
//! A tool does not reimplement its route. It builds the HTTP request the route expects and sends
//! it through the same router, so an agent and the workbench cannot see different behaviour, and
//! a fix to a route is a fix to its tool.
//!
//! Coverage is enforced: [`TOOLS`] and [`NOT_TOOLS`] together must name every route the API
//! serves, and a test reads the router's source to check it. A new route without a tool, or
//! without a reason in [`NOT_TOOLS`], fails the build's tests.
//!
//! `POST /mcp/short` ([`SHORT_PATH`]) is the same server with a `tools/list` of the four tools
//! that have no route of their own: two that tell of the others ([`LOOKUP_TOOLS`]) and two that
//! run them ([`STEP_TOOLS`]). A client keeps all of `tools/list` before it does anything; there
//! it keeps four tools and asks for the descriptions it needs.
//!
//! Authentication is the HTTP API's: an access token or a session, checked per tool by the
//! route it calls (see `router`). Requests carrying an `Origin` header from
//! anywhere but this host are refused, which stops a web page in a browser on the same machine
//! from driving the server (DNS rebinding).

use axum::body::Body;
use axum::extract::State;
use axum::http::{header, HeaderMap, Method, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde_json::{json, Map, Value};
use std::sync::Arc;
use tower::ServiceExt;

/// Protocol versions this endpoint speaks, newest first.
pub const PROTOCOL_VERSIONS: &[&str] = &["2025-06-18", "2025-03-26", "2024-11-05"];

/// One MCP tool: an HTTP route, described for an agent.
#[derive(Debug, Clone, Copy)]
pub struct Tool {
    pub name: &'static str,
    pub title: &'static str,
    pub description: &'static str,
    pub method: &'static str,
    /// The route, exactly as the router declares it (`:name` for a path parameter).
    pub path: &'static str,
    /// Query parameters the route reads.
    pub query: &'static [(&'static str, &'static str)],
    /// JSON Schema of the request body, when the route takes one.
    pub body: Option<fn() -> Value>,
    pub read_only: bool,
    pub destructive: bool,
}

/// A route that deliberately has no tool, and why.
#[derive(Debug, Clone, Copy)]
pub struct NotATool {
    pub method: &'static str,
    pub path: &'static str,
    pub reason: &'static str,
}

/// Why the routes that forward to service modules are not tools themselves.
const MODULE_ROUTES: &str =
    "forwards to a service module; each route a module declares is its own tool, listed by tools/list";

/// Routes that are not tools.
pub const NOT_TOOLS: &[NotATool] = &[
    NotATool {method:"POST",path:"/api/v1/recovery",reason:"Recovery kits contain offline private keys and must not enter tool conversations"},
    NotATool {method:"GET",path:"/api/v1/vcs/github/callback",reason:"One-time browser redirect for an interactive GitHub authorization"},
    NotATool {method:"GET",path:"/api/v1/vcs",reason:"Editor annotations reveal local source, repository metadata and Git author identities to direct administrators"},
    NotATool {method:"POST",path:"/api/v1/vcs",reason:"Version control grants interactive GitHub access and publishes engineering sources under explicit administrator review"},
    NotATool {method:"POST",path:"/api/v1/recovery/git",reason:"Git repository inspection and restore execute local process commands and are administrator-only"},
    NotATool {method:"POST",path:"/api/v1/recovery/archives",reason:"Paired nodes exchange encrypted binary archives here"},
    NotATool {
        method: "PUT",
        path: "/api/v1/slices/:project",
        reason: "called by the engineering node downloading a device here; download_device is the tool",
    },
    NotATool {
        method: "GET",
        path: "/api/v1/slices/:project",
        reason: "called by the engineering node comparing a device; compare_device is the tool",
    },
    NotATool {
        method: "POST",
        path: "/api/v1/callhome",
        reason: "called by a paired node calling this one home, as itself; list_fleet shows which do",
    },
    NotATool {
        method: "POST",
        path: "/api/v1/pairing/accept",
        reason: "called by another node pairing with this one, with the code it was given; pair_with_node is the tool",
    },
    NotATool {
        method: "DELETE",
        path: "/api/v1/pairing/peers/:node",
        reason: "called by a paired node to say it unpaired; unpair_node is the tool",
    },
    NotATool {
        method: "GET",
        path: "/api/v1/telemetry/stream",
        reason:
            "an endless Server-Sent Events stream; read_tag_values returns the same reading once",
    },
    NotATool {
        method: "POST",
        path: "/api/v1/auth/setup",
        reason:
            "creates the first administrator with the setup code from the controller's console; \
                 an MCP client already has an account, since it connects with that account's token",
    },
    NotATool {
        method: "POST",
        path: "/api/v1/auth/login",
        reason:
            "starts a browser session; an MCP client authenticates with an access token on its \
                 connection instead",
    },
    NotATool {
        method: "POST",
        path: "/api/v1/auth/logout",
        reason: "ends a browser session; an MCP connection has none (revoke_my_token ends a token)",
    },
    NotATool {
        method: "POST",
        path: "/api/v1/auth/lock",
        reason: "locks a browser session to the operator runtime; an MCP connection has no session, \
                 and its token always acts with its account's role",
    },
    NotATool {
        method: "GET",
        path: "/api/v1/projects/:id/:module/*rest",
        reason: MODULE_ROUTES,
    },
    NotATool {
        method: "POST",
        path: "/api/v1/projects/:id/:module/*rest",
        reason: MODULE_ROUTES,
    },
    NotATool {
        method: "PUT",
        path: "/api/v1/projects/:id/:module/*rest",
        reason: MODULE_ROUTES,
    },
    NotATool {
        method: "DELETE",
        path: "/api/v1/projects/:id/:module/*rest",
        reason: MODULE_ROUTES,
    },
    NotATool {
        method: "GET",
        path: "/api/v1/m/:module/*rest",
        reason: MODULE_ROUTES,
    },
    NotATool {
        method: "POST",
        path: "/api/v1/m/:module/*rest",
        reason: MODULE_ROUTES,
    },
    NotATool {
        method: "PUT",
        path: "/api/v1/m/:module/*rest",
        reason: MODULE_ROUTES,
    },
    NotATool {
        method: "DELETE",
        path: "/api/v1/m/:module/*rest",
        reason: MODULE_ROUTES,
    },
    NotATool {
        method: "POST",
        path: "/api/v1/modules/install",
        reason: "takes the package file itself as the request body; install_module_from_url installs one from where it is published",
    },
    NotATool {
        method: "GET",
        path: "/modules/:module/ui/*path",
        reason: "the files of a module's workbench UI, loaded by the browser",
    },
    NotATool {
        method: "GET",
        path: "/",
        reason: "the workbench's web page",
    },
    NotATool {
        method: "GET",
        path: "/assets/*path",
        reason: "the workbench's static files",
    },
];

/// Path parameter names in the router, and the argument name a tool uses for each.
const PARAMS: &[(&str, &str)] = &[
    ("id", "project_id"),
    ("screen", "screen_id"),
    ("dut", "datatype_id"),
    ("type", "type_id"),
    ("instance", "instance_id"),
    ("uri", "uri"),
    ("token", "token_id"),
    ("username", "username"),
    ("module", "module_id"),
    ("runtime", "runtime_id"),
    ("node", "node_id"),
    ("device", "device_id"),
];

fn argument_name(param: &str) -> &str {
    PARAMS
        .iter()
        .find(|(p, _)| *p == param)
        .map(|(_, a)| *a)
        .unwrap_or(param)
}

fn path_params(path: &str) -> Vec<&str> {
    path.split('/')
        .filter_map(|segment| segment.strip_prefix(':'))
        .collect()
}

const VIEW: (&str, &str) = (
    "view",
    "\"draft\" (default) for the version being edited, \"active\" for the released one",
);

fn plant_device_body() -> Value {
    json!({
        "type": "object",
        "required": ["name"],
        "properties": {
            "name": { "type": "string" },
            "node": { "type": ["string", "null"], "description": "This node's id or a paired node's id; null for none yet" }
        }
    })
}

fn confirm_body() -> Value {
    json!({
        "type": "object",
        "required": ["confirm"],
        "properties": { "confirm": { "type": "boolean", "description": "true: this changes what a running controller does, and it is meant" } }
    })
}

fn connect_runtimes_body() -> Value {
    json!({"type":"object","required":["logic","hmi","confirm"],"additionalProperties":false,
        "properties":{"logic":{"type":"string"},"hmi":{"type":"string"},"confirm":{"type":"boolean"}}})
}

fn symbol_body() -> Value {
    json!({"type":"object","required":["operation"],"additionalProperties":false,
        "properties":{"operation":{"type":"string","enum":["configure","link","unlink"]},
        "uri":{"type":"string"},"name":{"type":"string"},"scope":{"type":"string","enum":["public","runtime"]},
        "consumers":{"type":"array","items":{"type":"string"}},"from":{"type":"string"},"to":{"type":"string"},"route":{"type":"string"}}})
}

fn tag_export_body() -> Value {
    json!({"type":"object","required":["uri","access"],"additionalProperties":false,
        "properties":{"uri":{"type":"string"},"access":{"type":"string","enum":["off","R","W","RW"]},
        "mode":{"type":"string","enum":["cyclic","on_change","on_demand"]},"interval_ms":{"type":"integer","minimum":100,"maximum":60000}}})
}

fn download_plant_body() -> Value {
    let mut schema = confirm_body();
    schema["properties"]["expected_devices"] = json!({
        "type": "array",
        "description": "Optional guard. Include every reviewed plant device in order, using its node id or null. If the list has changed, the controller refuses the entire operation with HTTP 409.",
        "items": {
            "type": "object",
            "required": ["id", "name", "project", "node"],
            "properties": {
                "id": { "type": "string" },
                "name": { "type": "string" },
                "project": { "type": "string" },
                "node": { "type": ["string", "null"] }
            }
        }
    });
    schema
}

fn pairing_code_body() -> Value {
    json!({
        "type": "object",
        "properties": {
            "role": { "type": "string", "enum": ROLES, "description": "What the node that pairs may do here; engineer when absent" }
        }
    })
}

fn pair_body() -> Value {
    json!({
        "type": "object",
        "required": ["address", "fingerprint", "code"],
        "properties": {
            "address": { "type": "string", "description": "host:port where the node answers HTTPS" },
            "fingerprint": { "type": "string", "description": "SHA-256 of its certificate, 64 hex characters (spaces allowed)" },
            "code": { "type": "string", "description": "The pairing code made on that node" },
            "grant": { "type": "string", "enum": ROLES, "description": "What that node may do here; viewer when absent" },
            "call_home": { "type": "boolean", "description": "Call that node home: this node opens the connection and is reached over it, for when that node cannot reach this one (another subnet, NAT)" }
        }
    })
}

fn call_home_body() -> Value {
    json!({
        "type": "object",
        "required": ["call_home"],
        "properties": {
            "call_home": { "type": "boolean", "description": "Call that node home (this node opens the connection and is reached over it), or stop" }
        }
    })
}

fn node_body() -> Value {
    json!({
        "type": "object",
        "properties": {
            "name": { "type": "string", "maxLength": 64 },
            "site": { "type": "string", "maxLength": 128 },
            "role": { "type": "string", "enum": ["workstation", "edge", "server"] },
            "field_io": { "type": ["boolean", "null"], "description": "Read field devices whatever the role says; null follows the role (a server reads none). Applies at once." },
            "announce": { "type": ["boolean", "null"], "description": "Announce this node on the network whatever the role says; null follows the role (only an edge does)." },
            "http_on_network": { "type": "boolean", "description": "Also answer plain HTTP on the network (off: HTTP on this computer only, HTTPS on the network). Applies when the server next starts." }
        }
    })
}

fn object(description: &str) -> Value {
    json!({ "type": "object", "description": description })
}

const ROLES: [&str; 4] = ["viewer", "operator", "engineer", "admin"];

fn password_change_body() -> Value {
    json!({
        "type": "object",
        "required": ["current_password", "new_password"],
        "properties": {
            "current_password": { "type": "string" },
            "new_password": { "type": "string", "minLength": crate::auth::MIN_PASSWORD_LEN }
        }
    })
}

fn alarm_body() -> Value {
    json!({
        "type": "object",
        "required": ["id", "tag", "severity", "trigger"],
        "properties": {
            "id": { "type": "string", "minLength": 1, "maxLength": 128 },
            "tag": { "type": "string", "minLength": 1, "description": "Canonical tag URI shared by field I/O, logic and HMI" },
            "severity": { "type": "string", "enum": ["INFO", "WARNING", "MAJOR", "CRITICAL"] },
            "trigger": { "type": "string", "enum": ["HIGH", "LOW", "BOOLEAN"] },
            "threshold": { "type": "number" },
            "deadband": { "type": "number", "minimum": 0 },
            "on_delay_ms": { "type": "integer", "minimum": 0 },
            "off_delay_ms": { "type": "integer", "minimum": 0 },
            "latching": { "type": "boolean" }
        }
    })
}

fn shelve_alarm_body() -> Value {
    json!({
        "type": "object",
        "required": ["duration_ms"],
        "properties": { "duration_ms": { "type": "integer", "minimum": 1 } }
    })
}

fn audit_rotate_body() -> Value {
    json!({
        "type": "object",
        "required": ["reason", "expected_hash"],
        "additionalProperties": false,
        "properties": {
            "reason": { "type": "string", "minLength": 1, "maxLength": 240, "description": "Why the ledger is being archived and rotated" },
            "expected_hash": { "type": "string", "description": "Full hash of the newest record reviewed with read_audit. A change returns 409." }
        }
    })
}

fn write_tag_body() -> Value {
    json!({
        "type": "object",
        "required": ["value"],
        "properties": {
            "value": {
                "type": ["number", "boolean", "string"],
                "description": "The value in engineering units, as the tag is read: a number or a boolean; a text for a text tag (type TEXT in read_tag_values)"
            }
        }
    })
}

fn hmi_write_tag_body() -> Value {
    json!({
        "type": "object",
        "required": ["value", "project_id", "screen_id", "element_id", "reason"],
        "properties": {
            "value": { "type": ["number", "boolean"] },
            "project_id": { "type": "string", "minLength": 1 },
            "screen_id": { "type": "string", "minLength": 1 },
            "element_id": { "type": "string", "minLength": 1 },
            "reason": { "type": "string", "minLength": 1, "maxLength": 512, "description": "Why the operator is applying this HMI intent" }
        }
    })
}

fn simulation_sample_body() -> Value {
    json!({
        "type": "object",
        "required": ["uri", "type_name", "value"],
        "properties": {
            "uri": { "type": "string", "description": "Canonical tag URI declared by the connection" },
            "type_name": { "type": "string", "enum": ["BOOL", "U8", "U16", "U32", "U64", "I16", "I32", "I64", "F32", "F64"] },
            "value": { "type": ["number", "boolean"] }
        }
    })
}

fn new_token_body() -> Value {
    json!({
        "type": "object",
        "required": ["name"],
        "properties": { "name": { "type": "string", "description": "What the token is for" } }
    })
}

fn new_user_body() -> Value {
    json!({
        "type": "object",
        "required": ["username", "role", "password"],
        "properties": {
            "username": { "type": "string", "description": "1 to 64 of a-z 0-9 . _ -" },
            "display_name": { "type": "string" },
            "role": { "type": "string", "enum": ROLES },
            "password": { "type": "string", "minLength": crate::auth::MIN_PASSWORD_LEN }
        }
    })
}

fn user_change_body() -> Value {
    json!({
        "type": "object",
        "description": "Only the fields given change",
        "properties": {
            "display_name": { "type": "string" },
            "role": { "type": "string", "enum": ROLES },
            "disabled": { "type": "boolean" },
            "password": { "type": "string", "minLength": crate::auth::MIN_PASSWORD_LEN }
        }
    })
}

fn follow_body() -> Value {
    json!({
        "type": "object",
        "required": ["channel"],
        "properties": {
            "channel": { "type": "string", "enum": ["release", "rc", "dev"],
                         "description": "release: releases only; rc: also release candidates; dev: everything" },
            "pinned_version": { "type": ["string", "null"],
                                "description": "Stay on this version instead of following the channel; null to follow it" }
        }
    })
}

fn install_body() -> Value {
    json!({
        "type": "object",
        "properties": {
            "version": { "type": "string",
                         "description": "The version to install; absent installs the pinned version, or the newest on the channel" }
        }
    })
}

fn module_enabled_body() -> Value {
    json!({
        "type": "object",
        "required": ["enabled"],
        "properties": { "enabled": { "type": "boolean" } }
    })
}

fn install_url_body() -> Value {
    json!({
        "type": "object",
        "required": ["url", "sha256"],
        "properties": {
            "url": { "type": "string", "description": "Where the package (a zip) is published" },
            "sha256": { "type": "string", "description": "The SHA-256 the package must have" }
        }
    })
}

fn deployment_install_body() -> Value {
    json!({
        "type": "object",
        "required": ["profile"],
        "properties": {
            "profile": { "type": "string", "description": "A profile from list_deployment_profiles" },
            "target": { "type": "string", "description": "Target node id" },
            "source": { "type": "string", "description": "Profile archive path, file:// URL, or HTTP(S) URL" },
            "sha256": { "type": "string", "description": "SHA-256 of the complete profile archive" }
        }
    })
}

fn runtime_body() -> Value {
    json!({"type":"object","required":["action","profile","target"],"properties":{
        "action":{"type":"string","enum":["start","stop","restart","rollback","uninstall"]},
        "profile":{"type":"string"},"target":{"type":"string"}
    }})
}

fn peer_deployment_body() -> Value {
    let mut schema = deployment_install_body();
    schema["required"] = json!(["action", "target"]);
    schema["properties"]["action"] = json!({"type":"string","enum":["status","install","start","stop","restart","rollback","uninstall"]});
    schema
}

fn create_project_body() -> Value {
    json!({
        "type": "object",
        "required": ["id", "name", "description", "author"],
        "properties": {
            "id": { "type": "string", "description": "1 to 128 of A-Z a-z 0-9 _ -; not 'active' and not a device name of Windows (CON, PRN, AUX, NUL, COM0 to COM9, LPT0 to LPT9), in any letter case" },
            "name": { "type": "string" },
            "description": { "type": "string" },
            "author": { "type": "string" }
        }
    })
}

fn udt_schema() -> Value {
    json!({
        "type": "object",
        "required": ["name", "kind"],
        "properties": {
            "name": { "type": "string" },
            "kind": { "type": "string", "enum": ["STRUCT", "ENUM", "ALIAS"] },
            "members": {
                "type": "array",
                "description": "STRUCT: its fields",
                "items": {
                    "type": "object",
                    "required": ["name", "dataType"],
                    "properties": { "name": { "type": "string" }, "dataType": { "type": "string" } }
                }
            },
            "enumConstants": { "type": "array", "items": { "type": "string" }, "description": "ENUM: its values" },
            "baseType": { "type": "string", "description": "ALIAS: the type it names" }
        }
    })
}

/// The data type routes take the definition itself as the body.
fn datatype_body() -> Value {
    udt_schema()
}

fn watch_body() -> Value {
    json!({
        "type": "object",
        "oneOf":[{"required":["variables"]},{"required":["monitor"]}],
        "properties": {
            "monitor":{"type":"object","description":"Discover variables from the loaded build with runtime and task diagnostics. Requires project_id. Filter by path before expanding arrays.","properties":{"offset":{"type":"integer","minimum":0},"limit":{"type":"integer","minimum":1,"maximum":64},"filter":{"type":"string","maxLength":256}},"additionalProperties":false},
            "variables": {
                "type": "array",
                "minItems": 1,
                "maxItems": crate::runtimes::WATCH_LIMIT,
                "items": { "type": "string" },
                "description": "Variable names as the program declares them: level, pump.running, hist[2]. In a runtime of several programs, the program first: tank.level, tank.hist[2]"
            }
        }
    })
}

fn force_body() -> Value {
    json!({
        "type": "object",
        "required": ["variable", "value"],
        "properties": {
            "variable": {
                "type": "string",
                "description": "A variable as the program declares it: level, pump.running, hist[2]. In a runtime of several programs, the program first: tank.level"
            },
            "value": {
                "type": ["number", "boolean"],
                "description": "What to hold it at: a boolean or 0/1 for a BOOL, a number in the variable's range otherwise"
            }
        }
    })
}

fn release_body() -> Value {
    json!({
        "type": "object",
        "properties": {
            "variable": {
                "type": "string",
                "description": "The forced variable to release, named as it was forced; leave it out to release every one, in every program of the runtime"
            }
        }
    })
}

/// A task's kind: one object per type, each with the fields that type takes and no other.
fn task_kind() -> Value {
    let kind = |name: &str, required: &[&str], fields: Value| {
        let mut properties = json!({ "type": { "type": "string", "const": name } });
        if let (Some(p), Value::Object(f)) = (properties.as_object_mut(), fields) {
            p.extend(f);
        }
        let mut required: Vec<&str> = required.to_vec();
        required.insert(0, "type");
        json!({
            "type": "object",
            "required": required,
            "additionalProperties": false,
            "properties": properties
        })
    };
    let ms = |minimum: u64| json!({ "type": "integer", "minimum": minimum });
    json!({
        "type": "object",
        "description": "cyclic: every interval_ms, first phase_ms after RUN; cycle: again as soon as it ends, no sooner than min_cycle_ms after it last began; startup: once at every change to RUN, before any other task; event: at each rising edge of the BOOL tag, which a program of the runtime reads",
        "oneOf": [
            kind("cyclic", &["interval_ms"], json!({ "interval_ms": ms(1), "phase_ms": ms(0) })),
            kind("cycle", &[], json!({ "min_cycle_ms": ms(0) })),
            kind("startup", &[], json!({})),
            kind("event", &["tag"], json!({ "tag": { "type": "string", "minLength": 1 } }))
        ]
    })
}

/// A data block as a program uses it (`program.data[]`), and as a runtime holds it
/// (`data[]`): the compiler's JSON, with no field the route does not take.
fn data_schemas() -> (Value, Value) {
    let member = |written: bool| {
        let mut properties = json!({
            "name": { "type": "string" },
            "type": { "type": "string" },
            "offset": { "type": "integer", "minimum": 0, "description": "Inside the block, in bytes" },
            "size": { "type": "integer", "minimum": 0 }
        });
        let mut required = vec!["name", "type", "offset", "size"];
        if written {
            properties["written"] = json!({ "type": "boolean", "description": "Whether the program's code writes it, as the compiler says; a member has one writer in a runtime. Never change it: a program whose code writes a member its data says it does not write is faulted at the end of its first task run" });
            required.push("written");
        }
        json!({ "type": "object", "required": required, "additionalProperties": false, "properties": properties })
    };
    let layout = json!({ "type": "string", "pattern": "^[0-9a-f]{16}$", "description": "The layout hash the compiler gives: 16 lowercase hex digits" });
    let used = json!({
        "type": "object",
        "required": ["name", "type", "layout", "offset", "size", "constant", "members"],
        "additionalProperties": false,
        "description": "A data block the program declares in VAR_EXTERNAL, exactly as the logic compiler gives it in the compiled program's data; no route of this server returns it. Required for every block the code declares: the runtime module refuses a program whose symbols have a data block, or a member of one, that its data leaves out",
        "properties": {
            "name": { "type": "string", "description": "A block of the runtime's data" },
            "type": { "type": "string" },
            "layout": layout.clone(),
            "offset": { "type": "integer", "minimum": 0, "description": "Of the program's copy, in its memory" },
            "size": { "type": "integer", "minimum": 0 },
            "constant": { "type": "boolean", "description": "Declared VAR_EXTERNAL CONSTANT: it writes no member" },
            "members": { "type": "array", "items": member(true) }
        }
    });
    let held = json!({
        "type": "object",
        "required": ["name", "type", "layout", "size", "members"],
        "additionalProperties": false,
        "description": "A data block the runtime's programs share: one master copy, each member handed from its one writer to the programs that read it. A member's writer is the program whose code writes it, or the program in which a tag is bound into it: an input, or a published binding that is writable (a setpoint), naming the member as Block.member",
        "properties": {
            "name": { "type": "string", "description": "A letter or _ first, then letters, digits or _; not a program's name; in one runtime only" },
            "type": { "type": "string" },
            "layout": layout,
            "size": { "type": "integer", "minimum": 0 },
            "members": { "type": "array", "items": member(false), "description": "Its top-level members: the members of each program's data for this block without their written, which this list does not take; no two may share a byte" },
            "retain": { "type": "boolean", "description": "Whether its value is kept across a warm restart; left out, it is not" }
        }
    });
    (used, held)
}

fn runtimes_config_body() -> Value {
    let (used, held) = data_schemas();
    let program = json!({
        "type": "object",
        "required": ["name", "version", "interval_ms", "code"],
        "properties": {
            "name": { "type": "string", "description": "In a runtime of several programs, no '.', '[', ']' or spaces" },
            "built_from": { "type": "string", "description": "The project program this is a build of, as the logic module names it in its builds; left out of an instance written by hand. Not blank, and one program of one built_from per runtime" },
            "created": { "type": "string", "description": "The making of that project program, a mark the logic module gives it when it is made; left out of an instance written by hand. A program deleted and made again under its name has another, and is another program" },
            "version": { "type": "string" },
            "interval_ms": { "type": "integer", "minimum": 0, "description": "The interval of its implied cyclic task, at least 1 when no tasks are given; not used when tasks are given" },
            "code": { "type": "string", "description": "The compiled program, hex" },
            "symbols": { "description": "The compiler's symbol table" },
            "inputs": { "type": "array", "items": { "type": "object", "required": ["variable", "tag"], "properties": {
                "variable": { "type": "string" }, "tag": { "type": "string" },
                "of": { "type": "string", "enum": ["value", "good"], "description": "value (default), or good: a BOOL that says whether the tag is current" } } } },
            "outputs": { "type": "array", "items": { "type": "object", "required": ["variable", "tag", "safe"], "properties": {
                "variable": { "type": "string" }, "tag": { "type": "string" },
                "safe": { "type": ["number", "boolean"], "description": "What the tag is written whenever the program is not running" } } } },
            "published": { "type": "array", "items": { "type": "object", "required": ["variable", "tag"], "properties": {
                "variable": { "type": "string" }, "tag": { "type": "string", "description": "Owner.Variable or Owner.Block.Variable" },
                "writable": { "type": "boolean" } } } },
            "data": { "type": "array", "items": used, "description": "The data blocks it declares in VAR_EXTERNAL; left out, none" }
        }
    });
    let task = json!({
        "type": "object",
        "required": ["name", "kind", "priority", "programs"],
        "additionalProperties": false,
        "properties": {
            "name": { "type": "string", "description": "Letters, digits, - and _" },
            "kind": task_kind(),
            "priority": { "type": "integer", "minimum": 0, "maximum": 31, "description": "0 is the highest" },
            "watchdog_ms": { "type": "integer", "minimum": 1, "description": "How long it may owe a run before the runtime is put in fault; left out, ten intervals and at least 2 s for a cyclic or cycle task, 2 s for the others" },
            "programs": { "type": "array", "items": { "type": "string" }, "description": "Names of the runtime's programs, in the order they run; each program is in exactly one task" }
        }
    });
    json!({
        "type": "object",
        "required": ["instances"],
        "description": "The whole runtimes configuration; it replaces the saved one.",
        "properties": {
            "instances": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["id", "module", "run"],
                    "description": "One runtime: program, or programs with tasks; never both; data: the data blocks its programs share.",
                    "properties": {
                        "id": { "type": "string", "description": "Letters, digits, - and _" },
                        "module": { "type": "string", "description": "A runtime module's 'provides', for example vm" },
                        "run": { "type": "boolean", "description": "Whether it is put in RUN when loaded" },
                        "program": program,
                        "programs": { "type": "array", "items": program, "description": "Several programs in one runtime module process" },
                        "tasks": { "type": "array", "items": task, "description": "The tasks that run the programs; left out, one program runs cyclic at its interval_ms" },
                        "data": { "type": "array", "items": held, "description": "The data blocks its programs share; left out, none" }
                    }
                }
            }
        }
    })
}

fn io_config_body() -> Value {
    json!({
        "type": "object",
        "required": ["connections"],
        "description": "The whole I/O configuration; it replaces the saved one.",
        "properties": {
            "connections": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["id", "driver", "poll_interval_ms", "config"],
                    "properties": {
                        "id": { "type": "string" },
                        "driver": { "type": "string", "description": "A driver name from list_drivers" },
                        "poll_interval_ms": { "type": "integer", "minimum": 1 },
                        "cycle_timeout_ms": { "type": "integer", "minimum": 1 },
                        "config": object("The driver's configuration. Its JSON Schema is config_schema in list_modules.")
                    }
                }
            }
        }
    })
}

fn embedded_action_body() -> Value {
    let revision = json!({"type":"integer","minimum":1,"maximum":mythos_logic_runtime_core::banks::MAX_REVISION});
    json!({"type":"object","oneOf":[
        {"type":"object","additionalProperties":false,"required":["operation","program","revision","budget"],
         "properties":{"operation":{"const":"prepare"},"program":{"type":"string"},"revision":revision,
            "budget":{"type":"integer","minimum":1,"maximum":mythos_logic_runtime_core::banks::MAX_BUDGET}}},
        {"type":"object","additionalProperties":false,"required":["operation","artifact"],
         "properties":{"operation":{"const":"stage"},"artifact":{"type":"object","additionalProperties":false,
            "required":["key_id","message_b64","signature_b64"],
            "properties":{"key_id":{"type":"string"},"message_b64":{"type":"string"},"signature_b64":{"type":"string"}}}}},
        {"type":"object","additionalProperties":false,"required":["operation","revision"],
         "properties":{"operation":{"enum":["activate","rollback","boot","discard"]},"revision":revision}}
    ]})
}

fn artifact_security_edit_body() -> Value {
    json!({
        "type": "object",
        "oneOf": [
            { "required": ["operation", "key_id", "public_key_b64"], "properties": {
                "operation": { "const": "add_key" }, "key_id": { "type": "string" },
                "public_key_b64": { "type": "string" }
            } },
            { "required": ["operation", "key_id"], "properties": {
                "operation": { "const": "generate_key" }, "key_id": { "type": "string" }
            } },
            { "required": ["operation", "key_id"], "properties": {
                "operation": { "const": "revoke_key" }, "key_id": { "type": "string" },
                "revoked": { "type": "boolean" }
            } },
            { "required": ["operation", "key_id"], "properties": {
                "operation": { "const": "remove_key" }, "key_id": { "type": "string" }
            } },
            { "required": ["operation", "require_signatures"], "properties": {
                "operation": { "const": "set_policy" }, "require_signatures": { "type": "boolean" }
            } }
        ],
        "additionalProperties": false
    })
}

fn sign_runtimes_body() -> Value {
    json!({
        "type": "object",
        "required": ["key_id", "private_key_pkcs8_b64", "artifact_revision"],
        "additionalProperties": false,
        "properties": {
            "key_id": { "type": "string" },
            "private_key_pkcs8_b64": { "type": "string", "description": "Ephemeral base64 PKCS#8 Ed25519 private key. Never persisted by the controller." },
            "artifact_revision": { "type": "integer", "minimum": 1 },
            "revision": { "type": "string" },
            "start": { "type": "string", "enum": ["cold"] },
            "load": { "type": "string" }
        }
    })
}

/// Every tool, one per route.
/// The query every command to a runtime takes: the project the caller means.
const RUNTIME_PROJECT: &[(&str, &str)] = &[(
    "project_id",
    "the project you mean (list_runtimes: each runtime's project): if the runtime was started for another project, or for none known, it is refused with 409 and words saying which project the runtime runs, and nothing changes; left out, it is asked of whatever the runtime runs",
)];

pub const TOOLS: &[Tool] = &[
    Tool {
        name: "get_embedded_banks",
        title: "Read embedded program slots",
        description: "Read the isolated host trial for the project's rp2040 or esp32 profile. Each occupied slot is checked again against current trust. No board is accessed.",
        method: "GET",
        path: "/api/v1/projects/:id/embedded/:target",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "manage_embedded_banks",
        title: "Test a signed embedded program",
        description: "Engineer only. Host trial for rp2040 or esp32. Prepare a saved program and sign the decoded message_b64 externally. Stage the signed artifact in the inactive slot, replacing the previous fallback. Activate or discard by staged revision. Roll back by previous revision. Boot with highest_revision to test recovery. No private key, board or field I/O is involved in these requests.",
        method: "POST",
        path: "/api/v1/projects/:id/embedded/:target",
        query: &[],
        body: Some(embedded_action_body),
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "get_artifact_security",
        title: "Read artifact trust policy",
        description: "Read trusted Ed25519 public keys and whether this controller requires signatures on every runtime artifact. Private producer keys are never returned.",
        method: "GET",
        path: "/api/v1/system/artifact-security",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "edit_artifact_security",
        title: "Manage artifact trust policy",
        description: "As an administrator, add, generate, revoke or remove a trusted Ed25519 key, or enable signed-only runtime activation. Generated private material is returned exactly once and is never stored.",
        method: "POST",
        path: "/api/v1/system/artifact-security",
        query: &[],
        body: Some(artifact_security_edit_body),
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "sign_project_runtimes",
        title: "Sign a project's runtime artifacts",
        description: "Sign every program in a project's runtimes configuration with a trusted Ed25519 producer key, assign the explicit monotonic artifact_revision, save it through the normal validation path and apply it when the project is active. The private key is used only for this request.",
        method: "POST",
        path: "/api/v1/projects/:id/runtimes/sign",
        query: &[],
        body: Some(sign_runtimes_body),
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "get_auth_status",
        title: "Sign-in status",
        description: "Whether the controller still waits for its first administrator, and which account this connection acts as.",
        method: "GET",
        path: "/api/v1/auth/status",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "get_me",
        title: "My account",
        description: "The account this connection acts as: username, display name and role (viewer < operator < engineer < admin). A tool the role does not allow answers 403.",
        method: "GET",
        path: "/api/v1/auth/me",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "change_my_password",
        title: "Change my password",
        description: "Change this account's password. Every other browser session of the account ends.",
        method: "PUT",
        path: "/api/v1/auth/me/password",
        query: &[],
        body: Some(password_change_body),
        read_only: false,
        destructive: false,
    },
    Tool {
        name: "list_my_tokens",
        title: "List my access tokens",
        description: "This account's access tokens: id, name, when made and when last used. The tokens themselves are never shown again.",
        method: "GET",
        path: "/api/v1/auth/me/tokens",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "create_my_token",
        title: "Create an access token",
        description: "Make an access token for this account. The answer's 'secret' is the token, shown this once.",
        method: "POST",
        path: "/api/v1/auth/me/tokens",
        query: &[],
        body: Some(new_token_body),
        read_only: false,
        destructive: false,
    },
    Tool {
        name: "revoke_my_token",
        title: "Revoke an access token",
        description: "Revoke one of this account's access tokens by its id. A client using it is refused from then on.",
        method: "DELETE",
        path: "/api/v1/auth/me/tokens/:token",
        query: &[],
        body: None,
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "get_node",
        title: "This node",
        description: "This MythOS installation as a node: its id (never changes), name, site, role (workstation, edge or server), version, the module protocol it speaks, where it listens, and whether a restart is needed for the role's listening address to apply.",
        method: "GET",
        path: "/api/v1/node",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "update_node",
        title: "Rename this node or change its role",
        description: "Change this node's name, site, role, or whether it reads field devices or announces itself. A workstation listens on its own computer only, an edge or a server on every interface; a new listening address applies when the server next starts. A server reads no field devices unless field_io is set.",
        method: "PUT",
        path: "/api/v1/node",
        query: &[],
        body: Some(node_body),
        read_only: false,
        destructive: false,
    },
    Tool {
        name: "get_plant",
        title: "The devices of a plant",
        description: "A plant project's devices: each one's name, the project holding its configuration, and the node it is assigned to. A project with no plant of its own is one device, this controller (implicit: true); a project that is not stored is 404, never a plant. problems names two devices whose projects are one directory (neither is downloaded until one is removed); nothing is renamed or deleted.",
        method: "GET",
        path: "/api/v1/projects/:id/plant",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "set_plant_device",
        title: "Add or change a device",
        description: "Add a device to a plant (it gets a project of its own, <plant>--<device>), or rename it, or assign it to a node: this node's id or a paired node's (list_pairings), or null. A new device whose id differs only in letter case from a device of the plant, or whose project would be another device's project, is refused (422) naming that device. Changes of one plant made at once are made one after the other, each checked against the plant as the one before left it: none is lost.",
        method: "PUT",
        path: "/api/v1/projects/:id/plant/devices/:device",
        query: &[],
        body: Some(plant_device_body),
        read_only: false,
        destructive: false,
    },
    Tool {
        name: "remove_plant_device",
        title: "Remove a device",
        description: "Take a device out of a plant. Its project is kept. Made one after the other with any other change of the plant made at once: none is lost.",
        method: "DELETE",
        path: "/api/v1/projects/:id/plant/devices/:device",
        query: &[],
        body: None,
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "compare_device",
        title: "Compare a device with its node",
        description: "Whether the node a device is assigned to holds and runs exactly what the project says (same), something else (differs), holds it without running it (not_running), never got it (never_downloaded), or cannot be reached (unreachable, never reported as the same).",
        method: "GET",
        path: "/api/v1/projects/:id/plant/devices/:device/compare",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "download_device",
        title: "Download a device to its node",
        description: "Send a device's configuration to the node it is assigned to and make it what that node runs; on failure the node runs what it ran before. Changes what a running controller reads and shows: confirm must be true. Done only when what the device's project configures was put in force on that node; when the node installed it and made it active but nothing of it runs (field I/O off on that node, the tag bus unavailable, its I/O configuration refused, or no I/O manager), the state is not_in_force, in_force is false and why_not_in_force says why in that node's words; in_force is null when the node did not say (an earlier version). A device's project is installed under the name of its directory, which is its id: when its project file says another id, the answer's id_problem says so (in the words of the node it went to), and nothing is refused, renamed or rewritten.",
        method: "POST",
        path: "/api/v1/projects/:id/plant/devices/:device/download",
        query: &[],
        body: Some(confirm_body),
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "download_plant",
        title: "Download every device",
        description: "Download every assigned device of a plant, each reported: done, not_in_force (installed and active, nothing of it runs, and why), refused (and why), unreachable, or skipped (assigned to no node); complete only when each is done or skipped. confirm must be true. Done only when what the device's project configures was put in force on that node; when the node installed it and made it active but nothing of it runs (field I/O off on that node, the tag bus unavailable, its I/O configuration refused, or no I/O manager), the state is not_in_force, in_force is false and why_not_in_force says why in that node's words; in_force is null when the node did not say (an earlier version). A device's project is installed under the name of its directory, which is its id: when its project file says another id, the answer's id_problem says so (in the words of the node it went to), and nothing is refused, renamed or rewritten.",
        method: "POST",
        path: "/api/v1/projects/:id/plant/download",
        query: &[],
        body: Some(download_plant_body),
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "create_pairing_code",
        title: "Make a pairing code",
        description: "Make a one-use code, valid ten minutes, that another node pairs with this one by; the node that uses it may act here with the role given (an engineer when absent). Give the code to whoever pairs, with this node's certificate fingerprint (get_node) to compare.",
        method: "POST",
        path: "/api/v1/pairing/code",
        query: &[],
        body: Some(pairing_code_body),
        read_only: false,
        destructive: false,
    },
    Tool {
        name: "list_pairings",
        title: "Paired nodes",
        description: "The nodes this one is paired with: id, name, role, address, the certificate fingerprint pinned, the role each may act with here. Never a token.",
        method: "GET",
        path: "/api/v1/pairings",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "pair_with_node",
        title: "Pair with a node",
        description: "Pair with the node at an address (host:https-port), which must present the certificate with the fingerprint given (compare it with the one that node shows; a node heard by list_network_nodes announces it, but heard is not trusted), using a pairing code made on it.",
        method: "POST",
        path: "/api/v1/pairings",
        query: &[],
        body: Some(pair_body),
        read_only: false,
        destructive: false,
    },
    Tool {
        name: "set_call_home",
        title: "Call a paired node home",
        description: "Call a paired node home, or stop: this node opens the connection to it and is reached over that, for when that node cannot reach this one (another subnet, NAT). Set on the node that cannot be reached.",
        method: "PUT",
        path: "/api/v1/pairings/:node",
        query: &[],
        body: Some(call_home_body),
        read_only: false,
        destructive: false,
    },
    Tool {
        name: "list_fleet",
        title: "List the fleet",
        description: "Every paired node, asked now: how it is reached (direct, or calling home), whether it answered and why not, its name, role, site and version, and what it runs (project and slice hash).",
        method: "GET",
        path: "/api/v1/fleet",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "paired_node_status",
        title: "Reach a paired node",
        description: "Ask a paired node who it is, over its pinned certificate and as this node: whether it can be reached, and what it says.",
        method: "GET",
        path: "/api/v1/pairings/:node/status",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "unpair_node",
        title: "Unpair a node",
        description: "Forget a paired node (its token is refused at once) and tell it, so it forgets this node too.",
        method: "DELETE",
        path: "/api/v1/pairings/:node",
        query: &[],
        body: None,
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "get_update_status",
        title: "Version and installation",
        description: "The version this server runs, the installation it can update (installed versions, the current and previous one, the channel followed or the pinned version), or why it has none.",
        method: "GET",
        path: "/api/v1/updates",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "list_releases",
        title: "Published releases",
        description: "Every release the release feed publishes: version, channel, title, release notes, when published, whether it has a bundle for this platform, whether it is installed or current, and which one the followed channel or pin would install. A feed that cannot be read is an error, never a list.",
        method: "GET",
        path: "/api/v1/updates/releases",
        query: &[("refresh", "true to ask the feed again instead of using the last reading (kept 5 minutes)")],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "set_update_follow",
        title: "Follow a channel or a version",
        description: "Choose what the installation follows: a channel (release, rc, dev), or one pinned version. Administrators only.",
        method: "PUT",
        path: "/api/v1/updates/follow",
        query: &[],
        body: Some(follow_body),
        read_only: false,
        destructive: false,
    },
    Tool {
        name: "install_update",
        title: "Install a release",
        description: "Download a release's bundle for this platform, check its SHA-256, check that it runs, and make it the current version. The running server keeps its version until restarted ('restart_required'). Administrators only.",
        method: "POST",
        path: "/api/v1/updates/install",
        query: &[],
        body: Some(install_body),
        read_only: false,
        destructive: false,
    },
    Tool {
        name: "rollback_update",
        title: "Roll back",
        description: "Make the previously current version current again; it is still installed, so nothing is downloaded. Administrators only.",
        method: "POST",
        path: "/api/v1/updates/rollback",
        query: &[],
        body: None,
        read_only: false,
        destructive: false,
    },
    Tool {
        name: "list_deployment_profiles",
        title: "List deployment profiles",
        description: "The product profiles this release knows how to package, including explicit planned states. Use this before offering an install action.",
        method: "GET",
        path: "/api/v1/deployment/profiles",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "discover_deployment_targets",
        title: "Discover runtimes and connectors",
        description: "One inventory for the local node, installed runtime modules, connector drivers, active connections and profile support. Network discovery reports an explicit unsupported state when it is not attached.",
        method: "GET",
        path: "/api/v1/deployment/discovery",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "install_deployment_profile",
        title: "Install a deployment profile",
        description: "Install a checksum-verified product profile on this node using the shared profile transport. The answer reports the installed directory, module activation state and whether a controller restart is required. Use manage_paired_deployment for paired targets.",
        method: "POST",
        path: "/api/v1/deployment/install",
        query: &[],
        body: Some(deployment_install_body),
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "manage_deployment_runtime",
        title: "Manage an installed runtime",
        description: "Start, stop, restart, roll back or uninstall an installed runtime. Stop it before updating, rolling back or removing it. Administrator only.",
        method: "POST",
        path: "/api/v1/deployment/runtime",
        query: &[],
        body: Some(runtime_body),
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "manage_paired_deployment",
        title: "Manage a paired deployment",
        description: "Read status or install and manage runtime profiles over a pinned pairing. Install requires an HTTP(S) URL and SHA-256. Changes require admin on both nodes.",
        method: "POST",
        path: "/api/v1/deployment/peer",
        query: &[],
        body: Some(peer_deployment_body),
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "set_module_enabled",
        title: "Switch a module on or off",
        description: "Disable or enable a module by its manifest id. A disabled driver's connections stop with CONFIG_ERROR naming the reason; a disabled service answers nothing. Administrators only.",
        method: "PUT",
        path: "/api/v1/modules/:module/enabled",
        query: &[],
        body: Some(module_enabled_body),
        read_only: false,
        destructive: false,
    },
    Tool {
        name: "install_module_from_url",
        title: "Install a module package",
        description: "Download a module package from a URL, check that its SHA-256 is the one given, check every file against its checksums and that its executable for this platform runs and is the module its manifest says, then install it and start using it. Administrators only.",
        method: "POST",
        path: "/api/v1/modules/install-url",
        query: &[],
        body: Some(install_url_body),
        read_only: false,
        destructive: false,
    },
    Tool {
        name: "remove_module",
        title: "Remove an installed module",
        description: "Stop a module installed from a package and remove its executable and UI. A module that is part of the MythOS installation cannot be removed, only disabled. Administrators only.",
        method: "DELETE",
        path: "/api/v1/modules/:module",
        query: &[],
        body: None,
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "list_users",
        title: "List accounts",
        description: "Every account of the controller and its role. Administrators only.",
        method: "GET",
        path: "/api/v1/users",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "create_user",
        title: "Create an account",
        description: "Create an account with a role and an initial password. Administrators only.",
        method: "POST",
        path: "/api/v1/users",
        query: &[],
        body: Some(new_user_body),
        read_only: false,
        destructive: false,
    },
    Tool {
        name: "update_user",
        title: "Change an account",
        description: "Change an account's display name, role, disabled flag or password. Disabling it or setting its password ends its sessions. The last enabled administrator cannot be demoted or disabled. Administrators only.",
        method: "PUT",
        path: "/api/v1/users/:username",
        query: &[],
        body: Some(user_change_body),
        read_only: false,
        destructive: false,
    },
    Tool {
        name: "delete_user",
        title: "Delete an account",
        description: "Delete an account and its access tokens. The last enabled administrator cannot be deleted. Administrators only.",
        method: "DELETE",
        path: "/api/v1/users/:username",
        query: &[],
        body: None,
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "get_health",
        title: "Server health",
        description: "Whether the server is up.",
        method: "GET",
        path: "/api/v1/health",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "list_alarms",
        title: "List alarms",
        description: "Alarm state bound to canonical tag URIs, including quality and acknowledgement state.",
        method: "GET",
        path: "/api/v1/alarms",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "list_alarm_events",
        title: "List alarm events",
        description: "Recent durable alarm transition events.",
        method: "GET",
        path: "/api/v1/alarm-events",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "alarm_runtime_status",
        title: "Alarm runtime status",
        description: "Scanner-owned alarm admission counters and whether the runtime is degraded.",
        method: "GET",
        path: "/api/v1/alarm-runtime/status",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "create_alarm",
        title: "Create alarm",
        description: "Create a durable alarm bound to a shared canonical tag URI. The tag quality is exposed with the alarm and only GOOD samples drive the trigger state.",
        method: "POST",
        path: "/api/v1/alarms",
        query: &[],
        body: Some(alarm_body),
        read_only: false,
        destructive: false,
    },
    Tool {
        name: "update_alarm",
        title: "Update alarm",
        description: "Replace one alarm definition while keeping its shared tag binding explicit.",
        method: "PUT",
        path: "/api/v1/alarms/:id",
        query: &[],
        body: Some(alarm_body),
        read_only: false,
        destructive: false,
    },
    Tool {
        name: "delete_alarm",
        title: "Delete alarm",
        description: "Delete one alarm definition and its future event history.",
        method: "DELETE",
        path: "/api/v1/alarms/:id",
        query: &[],
        body: None,
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "acknowledge_alarm",
        title: "Acknowledge alarm",
        description: "Acknowledge an active or latched alarm.",
        method: "POST",
        path: "/api/v1/alarms/:id/acknowledge",
        query: &[],
        body: None,
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "shelve_alarm",
        title: "Shelve alarm",
        description: "Shelve an alarm for a bounded duration in milliseconds.",
        method: "POST",
        path: "/api/v1/alarms/:id/shelve",
        query: &[],
        body: Some(shelve_alarm_body),
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "unshelve_alarm",
        title: "Unshelve alarm",
        description: "Remove shelving from an alarm and resume its state machine.",
        method: "POST",
        path: "/api/v1/alarms/:id/unshelve",
        query: &[],
        body: None,
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "connect_runtimes",
        title: "Connect managed runtimes",
        description: "As administrator, pair this plant's active managed Logic and HMI nodes as mutual viewers. Supply both reviewed node IDs and confirm true. Existing pairings stay unchanged.",
        method: "POST",
        path: "/api/v1/projects/:id/plant/connect",
        query: &[],
        body: Some(connect_runtimes_body),
        read_only: false,
        destructive: true,
    },
    Tool {
        name:"project_symbols",title:"Project symbols",description:"Browse saved declarations, tag names, mappings, access and cross references.",
        method:"GET",path:"/api/v1/projects/:id/symbols",query:&[],body:None,read_only:true,destructive:false,
    },
    Tool {
        name:"edit_symbol",title:"Configure a project symbol",description:"Configure a local uri, name, scope and consumer node IDs. Link from a plant device to another as name, or unlink route in the receiver project.",
        method:"PUT",path:"/api/v1/projects/:id/symbols",query:&[],body:Some(symbol_body),read_only:false,destructive:true,
    },
    Tool {
        name: "global_tags",
        title: "Browse global tags",
        description: "List local public tags and remote device samples with source, type, quality, link status and effective OPC UA exports.",
        method: "GET",
        path: "/api/v1/global-tags",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "tag_exports",
        title: "List project OPC UA exports",
        description: "Read configured per-tag permissions and update intervals for the project.",
        method: "GET",
        path: "/api/v1/projects/:id/tag-exports",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "set_tag_export",
        title: "Configure one OPC UA export",
        description: "Set R, W or RW with interval_ms (100 through 60000) for a local public tag or remove its rule with off. A gateway must be commissioned separately.",
        method: "PUT",
        path: "/api/v1/projects/:id/tag-exports",
        query: &[],
        body: Some(tag_export_body),
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "list_tags",
        title: "List tags",
        description: "Every tag that exists: its URI, tag bus slot, description and access mode. A tag exists because a running connection feeds it.",
        method: "GET",
        path: "/api/v1/tags",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "rotate_audit",
        title: "Archive and rotate audit ledger",
        description: "Engineer or admin. Archive the validated ledger on this controller. The next segment begins with audit_rotate linking to that archive. Refresh and compare the newest record before retrying an uncertain result.",
        method: "POST",
        path: "/api/v1/system/audit/rotate",
        query: &[],
        body: Some(audit_rotate_body),
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "read_audit",
        title: "Read audit records",
        description: "Read the newest durable host audit records. Records form a SHA-256 integrity chain. The chain is tamper-evident but is not a cryptographic signature or external trust anchor.",
        method: "GET",
        path: "/api/v1/system/audit",
        query: &[("limit", "Maximum number of newest records to return, bounded by the server")],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "read_history",
        title: "Read historian samples",
        description: "Read bounded, timestamped samples admitted by the field-I/O scanner. Results preserve source timestamps, declared type, quality code and null values for failed reads. The store is durable with crash recovery and retention quotas.",
        method: "GET",
        path: "/api/v1/history",
        query: &[
            ("uri", "Exact canonical tag URI"),
            ("from_ns", "Inclusive source timestamp lower bound in Unix nanoseconds"),
            ("to_ns", "Inclusive source timestamp upper bound in Unix nanoseconds"),
            ("limit", "Maximum newest matching records, bounded by the server"),
        ],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "history_status",
        title: "Historian status",
        description: "Report historian availability, accepted samples, dropped scanner batches and persistence errors.",
        method: "GET",
        path: "/api/v1/history/status",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "read_tag_values",
        title: "Read tag values",
        description: "Each tag's current value, type and quality, read from the tag bus now. Only a quality_name of GOOD means the value is current; anything else is stale or was never read. A STRING a program publishes is answered here too, with type TEXT and its text as the value: it is kept beside the tag bus, has no slot, and is not in list_tags.",
        method: "GET",
        path: "/api/v1/tags/values",
        query: &[("prefix", "Only tags whose URI starts with this")],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "list_remote_devices",
        title: "List the plant's other devices",
        description: "The other devices of the plant this node runs whose tags are read here over the pairing, each with its link: connected, connecting or lost (and why). Their tags appear in read_tag_values named with the device, as edge1:Boiler.U1.p; while a link is lost they are BAD_COMM_FAILURE with no value.",
        method: "GET",
        path: "/api/v1/remote",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "get_tag",
        title: "Get a tag",
        description: "One tag's metadata.",
        method: "GET",
        path: "/api/v1/tags/:uri",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "write_tag",
        title: "Write a value to a field device",
        description: "Write a value to the field device behind a tag, as an operator. Only a tag whose access_mode is READ_WRITE can be written (a text tag is in no list that says so: one published read-only answers 409). The answer's 'written' is true when the device confirmed, false when nothing reached it, and \"unknown\" when a request went out and no confirmation came back. The tag's value does not change with the write: read it again after the next poll to see what the device now holds. A setpoint a control program publishes is written the same way, and its program takes it at its next task run. A STRING published as a setpoint is a text tag (type TEXT in read_tag_values, not in list_tags): it is written a text, whole; one longer than the STRING, or with a character a STRING does not hold (one byte each), is refused and nothing is written. A text is refused (422) for a tag of the bus, and a number or a boolean for a text tag.",
        method: "PUT",
        path: "/api/v1/tags/:uri/value",
        query: &[],
        body: Some(write_tag_body),
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "write_hmi_tag",
        title: "Apply an HMI operator intent",
        description: "Apply a confirmed HMI write with the active project, released screen, field id and operator reason. Requires a fresh GOOD, unforced, public READ_WRITE boolean or numeric tag outside simulation. The controller verifies the released binding, enforces ownership, waits for confirmation and audits the attempt and result.",
        method: "PUT",
        path: "/api/v1/hmi/tags/:uri/value",
        query: &[],
        body: Some(hmi_write_tag_body),
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "list_projects",
        title: "List projects",
        description: "Every project stored on the controller, by the name of the directory it is stored as: its id. Ids that differ only in letter case are one id: any route given an id in another case reaches the same project, and uses and answers its directory name. An id that matches two directories only by letter case (made on a case-sensitive filesystem before the rule) is refused (409) by every project route, naming both; each is reached by its exact name. Only a real directory is a project: a symbolic link, a junction or a file under the storage root is not listed, never followed, every project route answers 404 with words saying what it is, and no project is made over it (400).",
        method: "GET",
        path: "/api/v1/projects",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "create_project",
        title: "Create a project",
        description: "Create an empty project. It is not made active. An id that differs only in letter case from a project's id is refused (400), with words naming that project: ids that differ only in case are one id. A device name of Windows (CON, PRN, AUX, NUL, COM0 to COM9, LPT0 to LPT9, in any letter case) is refused (400) on every operating system, so every project can be copied to every node; a project stored under one before is reached by its exact name only.",
        method: "POST",
        path: "/api/v1/projects",
        query: &[],
        body: Some(create_project_body),
        read_only: false,
        destructive: false,
    },
    Tool {
        name: "get_active_project",
        title: "Active project",
        description: "The project the controller is running, or null: project_id is the name of the directory it is stored as, however it was spelled when activated.",
        method: "GET",
        path: "/api/v1/projects/active",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "get_project",
        title: "Get a project",
        description: "One project's configuration, as its file stores it, plus project_id: the name of the directory it is stored as, which is the id every route addresses it by (an id in another letter case reaches it too). When the file's own id says something else (a copied folder, a file edited by hand), id_problem says so; nothing is renamed or rewritten.",
        method: "GET",
        path: "/api/v1/projects/:id",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "activate_project",
        title: "Activate a project",
        description: "Make this the project the controller runs. Field I/O switches to its configuration at once: the previous project's connections stop. The answer's project_id is the name of the directory the id resolves to (ids that differ only in letter case are one id), and that is what get_active_project answers from then on.",
        method: "POST",
        path: "/api/v1/projects/:id/activate",
        query: &[],
        body: None,
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "list_datatypes",
        title: "List data types",
        description: "A project's user data types (UDTs).",
        method: "GET",
        path: "/api/v1/projects/:id/datatypes",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "create_datatype",
        title: "Create a data type",
        description: "Add a user data type to a project.",
        method: "POST",
        path: "/api/v1/projects/:id/datatypes",
        query: &[],
        body: Some(datatype_body),
        read_only: false,
        destructive: false,
    },
    Tool {
        name: "get_datatype",
        title: "Get a data type",
        description: "One user data type.",
        method: "GET",
        path: "/api/v1/projects/:id/datatypes/:dut",
        query: &[VIEW],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "delete_datatype",
        title: "Delete a data type",
        description: "Remove a user data type.",
        method: "DELETE",
        path: "/api/v1/projects/:id/datatypes/:dut",
        query: &[],
        body: None,
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "save_datatype_draft",
        title: "Save a data type draft",
        description: "Replace a user data type's draft definition.",
        method: "PUT",
        path: "/api/v1/projects/:id/datatypes/:dut/draft",
        query: &[],
        body: Some(datatype_body),
        read_only: false,
        destructive: false,
    },
    Tool {
        name: "release_datatype",
        title: "Release a data type",
        description: "Release a user data type's draft.",
        method: "POST",
        path: "/api/v1/projects/:id/datatypes/:dut/release",
        query: &[],
        body: None,
        read_only: false,
        destructive: false,
    },
    Tool {
        name: "get_io_status",
        title: "Field I/O status",
        description: "Each running connection: its state, why it is not running when it is not, its tags, and how its last poll cycle went.",
        method: "GET",
        path: "/api/v1/io/status",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "list_drivers",
        title: "List drivers",
        description: "The driver names a connection may use.",
        method: "GET",
        path: "/api/v1/io/drivers",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "inject_simulation_sample",
        title: "Inject a manual simulation sample",
        description: "Engineer-only. Inject one explicitly typed sample into a connection configured with mode manual_simulation. The tag is marked UNCERTAIN_SUBSTITUTE and SIMULATION_ACTIVE. Physical writes are disabled and every attempt is audited.",
        method: "POST",
        path: "/api/v1/io/simulation/:connection",
        query: &[],
        body: Some(simulation_sample_body),
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "list_modules",
        title: "List modules",
        description: "The modules the server found, each with its manifest and the JSON Schema of the configuration it accepts, and the executables that could not be used as modules.",
        method: "GET",
        path: "/api/v1/modules",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "rescan_modules",
        title: "Look for modules again",
        description: "Find modules again now and swap every running connection whose module changed to the installed build. Reports what changed.",
        method: "POST",
        path: "/api/v1/modules/rescan",
        query: &[],
        body: None,
        read_only: false,
        destructive: false,
    },
    Tool {
        name: "get_io_config",
        title: "Get a project's I/O configuration",
        description: "The connections a project is configured to read, or null.",
        method: "GET",
        path: "/api/v1/projects/:id/io",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "save_io_config",
        title: "Save a project's I/O configuration",
        description: "Check and save a project's whole I/O configuration. A configuration with any problem is refused whole, naming every problem. For the active project it is applied at once, changing only the connections that differ; the answer's changes says which. When applied is false, why_not_applied says why (another project runs, none does, this server has no field I/O manager, or field I/O did not take it: switched off on this node, the tag bus unavailable, in the words get_io_status gives); applied is never true when nothing was put in force.",
        method: "PUT",
        path: "/api/v1/projects/:id/io",
        query: &[],
        body: Some(io_config_body),
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "list_runtimes",
        title: "List the runtimes of this node",
        description: "Every program this node executes: its mode (run, stop, fault, or unreachable when its module does not answer) and why, scan count and times (null when nothing is known: the module does not answer, or no scan has run; never 0 in their place), and each output with what the device last confirmed and whether it is at its safe value. A runtime with tasks written out also lists its programs with their versions and each task with its runs, overruns, preemptions and run times; its interval_ms is that of its fastest cyclic task, null when it has none. A runtime with data blocks lists them in data, each member with its writer: the program that writes it, null when none does. Each runtime says project: the project it was started for, null when none was known; while a project is being activated it is still the project before, until that project's runtimes are replaced. Also the runtime modules found, each with the target profile a program is compiled for.",
        method: "GET",
        path: "/api/v1/runtimes",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "run_runtime",
        title: "Put a program in RUN",
        description: "Put a loaded program in RUN. From stop or fault this is a warm restart: its RETAIN variables keep the values they had, the others take their initial values (cold_start_runtime starts from initial values only). It takes effect at the runtime's next exchange; read list_runtimes to see. Pass project_id, the project you mean: a runtime started for another project (list_runtimes: project), or for none known, refuses with 409 and words saying which, and nothing changes; without it the runtime is asked whatever project it runs.",
        method: "POST",
        path: "/api/v1/runtimes/:runtime/run",
        query: RUNTIME_PROJECT,
        body: None,
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "cold_start_runtime",
        title: "Start a program again from its initial values",
        description: "A cold restart: every variable of the program takes its initial value, RETAIN variables included (the values kept for them are replaced), and the program runs. A program in RUN is restarted too, so its outputs may change at once. It takes effect at the runtime's next exchange; read list_runtimes to see. Pass project_id, the project you mean: a runtime started for another project (list_runtimes: project), or for none known, refuses with 409 and words saying which, and nothing changes; without it the runtime is asked whatever project it runs.",
        method: "POST",
        path: "/api/v1/runtimes/:runtime/cold-start",
        query: RUNTIME_PROJECT,
        body: None,
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "stop_runtime",
        title: "Put a program in STOP",
        description: "Stop a program. Its outputs are written their safe values and its published tags stop being current. Pass project_id, the project you mean: a runtime started for another project (list_runtimes: project), or for none known, refuses with 409 and words saying which, and nothing changes; without it the runtime is asked whatever project it runs.",
        method: "POST",
        path: "/api/v1/runtimes/:runtime/stop",
        query: RUNTIME_PROJECT,
        body: None,
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "watch_runtime",
        title: "Read a program's variables",
        description: "The values of a running program's variables as its last scan left them: any variable, bound to a tag or not, and one element of an array as name[2] or name[1,3]. It changes nothing in the program. Each value comes with its type; a variable the program does not have, or one with no single value (a whole array, a structure), has an error instead. 'state' says which program and version answered and whether it is in run: values read from a stopped or faulted program are what it stopped with. 'age_ms' is how long ago the runtime was read, and 'state.scan_age_us' how long before that the program last completed a scan (absent before its first scan, from a module that does not say, and from a runtime of several tasks, whose state.tasks give each task's run_age_us instead): a program that has stopped scanning still answers in run, with its last values and a scan age that grows, so values are current only while the scan age is within two of the program's intervals (list_runtimes: interval_ms) plus its longest scan (state.max_scan_us). 'fresh_ms' is how old an answer may be and still be given at once. The first call waits for the runtime's next exchange; calls within a few seconds of each other answer at once. Each list of variables is a watch of its own: callers watching one runtime with other lists do not disturb each other, and callers with the very same list (the same names in the same order) share one watch and one answer. The runtime is read at each exchange for the union of every list watched of it, each name once, at most 256 names, and keeps at most 256 lists: a new list that would pass either is refused with 409 and words saying why, nothing is watched, and a list already watched is never refused. A list nobody asks for again within 5 s is let go and no longer counts. A name the runtime's module gave no value for has value null and an error, never a value. Pass project_id, the project you mean: a runtime started for another project (list_runtimes: project), or for none known, refuses with 409 and words saying which, and nothing changes; without it the runtime is asked whatever project it runs.",
        method: "POST",
        path: "/api/v1/runtimes/:runtime/watch",
        query: RUNTIME_PROJECT,
        body: Some(watch_body),
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "force_runtime_variable",
        title: "Force a variable of a running program",
        description: "Hold a variable of a running program at a value (a BOOL or a number; one element of an array as name[2]). Whatever its inputs and the program say, it reads and is written as that value: an output bound to it is written it to the device, a published tag gives it, and an operator's setpoint to it is refused. It holds until released (release_runtime_forces), until the program leaves run (stopped or faulted), or until a program is loaded again. A program that is not in run is refused. The answer's state.forced lists every forced variable; list_runtimes shows them too, with forced_tags: every tag bound to a forced variable. It is carried out at the runtime's next exchange; an answer of 504 means it was not carried out. Pass project_id, the project you mean: a runtime started for another project (list_runtimes: project), or for none known, refuses with 409 and words saying which, and nothing changes; without it the runtime is asked whatever project it runs.",
        method: "POST",
        path: "/api/v1/runtimes/:runtime/force",
        query: RUNTIME_PROJECT,
        body: Some(force_body),
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "release_runtime_forces",
        title: "Release forced variables of a program",
        description: "Release one forced variable (body.variable), or every forced variable of the runtime, in every program it runs (no variable). The program decides the value again from its next scan, so an output bound to it may change at once. A variable that is not forced is refused. Pass project_id, the project you mean: a runtime started for another project (list_runtimes: project), or for none known, refuses with 409 and words saying which, and nothing changes; without it the runtime is asked whatever project it runs.",
        method: "POST",
        path: "/api/v1/runtimes/:runtime/release",
        query: RUNTIME_PROJECT,
        body: Some(release_body),
        read_only: false,
        destructive: true,
    },
    Tool {
        name: "get_runtimes_config",
        title: "Get a project's runtimes",
        description: "The programs a project is configured to run, with their bindings to tags, or null, and its revision: the lower hex SHA-256 of the stored file's bytes as read (of no bytes when the project has none), which changes with any change to the file's bytes, by a save or by hand. An empty file has no bytes either, so it has the revision of no file: the read refuses it (it is not a configuration), and a save passing the revision of no file replaces it. Pass the revision to save_runtimes_config: the save is then refused with 409 if the configuration has changed since this read. A save without it can overwrite a save made since the read.",
        method: "GET",
        path: "/api/v1/projects/:id/runtimes",
        query: &[],
        body: None,
        read_only: true,
        destructive: false,
    },
    Tool {
        name: "save_runtimes_config",
        title: "Save a project's runtimes",
        description: "Check and save the programs a project runs. Each instance names a runtime module (list_runtimes shows them), whether to run at once, and a program: its code and symbols as the logic compiler made them, its data (each data block its code declares in VAR_EXTERNAL, as the compiler gave it; required when it declares any), the tags read into variables (inputs), the variables written to field tags with the safe value each tag takes whenever the program is not running (outputs), and the variables published as tags named Owner.Variable (published; writable makes one a setpoint an operator may write). A runtime of several programs gives them in programs instead of program, and tasks that say which task runs each (cyclic, cycle, startup or event, at a priority from 0, the highest, to 31); its variables are then named program.variable. A runtime module that does not say it runs tasks is refused such a runtime. An instance's data lists the data blocks its programs share: each block in one runtime only, each member written by one program at most, where a tag bound into a member (an input, or a writable published binding, naming it as Block.member) makes the program that binds it the member's writer; such a binding is refused in a block the program declares CONSTANT; a runtime module that does not say it hands data blocks over is refused a runtime with data. The layout hash, offsets and written flags of a block come only from the logic compiler: no route of this server returns them. The module loads each program to check it; anything that does not load is refused and nothing is saved. For the active project the runtimes are then made to match: 'applied' true says the configuration was put in force, not that every program started. When applied is false, why_not_applied says why (another project runs, none does, the marker names a project that is not stored or matches two, or field I/O did not take it: switched off on this node, the tag bus unavailable, the project's I/O configuration refused, in the words get_io_status gives); applied is never true when nothing was put in force. 'changes.failed' lists each instance that did not start, with why; read list_runtimes for what runs. A new build of the same programs of the same project in run replaces it online (the same programs: by built_from and created when every program of both gives built_from, else by PROGRAM name, so a running instance that names no project program is replaced online by a build of any program of the same PROGRAM name; never a build of a project made active since the running one was started): it takes over every variable of the same name, type and size (RETAIN or not) and scans on, its outputs never going to their safe values; start=cold starts every program it starts or replaces from its initial values instead, RETAIN ones included. 'changes.runtimes' says for each how it started: start online (with carried, the count, and dropped and initialized, the variables that did not carry over and why), warm (RETAIN values kept, the rest initial; why says why not online) or cold. Forces are released by a load either way. A program may name the project program it is a build of (built_from, given by the logic module's builds): two instances holding programs of one built_from are refused, and nothing is saved. RETAIN values are kept per runtime id and per program: a start gives a program only the values kept for it (by built_from and created when both name one, else by program name; a program made again under its name is another program), and none when values kept for two programs could be it; 'changes.runtimes' lists in not_given each kept value it did not give, and why. The one exception is a retain file written before values were kept per program (a JSON array): it is given once, as it is, to whatever the runtime runs at its next warm start, not_given then empty, and written again per program. When the values kept for a runtime were not read (a retain file that cannot be read, is of no form known, or holds the key $serde_json::private::RawValue), its entry in 'changes.runtimes' gives why in retain_unread, naming the file, and no value kept was given to it: started warm its RETAIN variables took their initial values, changed online (start 'online') they kept the values of the build that ran, and a cold load (start 'cold') gives none in any case, which its words say; retain_unread is null otherwise. A retain file that was not read is moved aside, unchanged, in its directory as <id>.json.unread-<UTC time>, before anything is written in its place, and retain_unread ends saying where it now is, or that it was no longer there to move (moved or removed since it was read: the values are then kept in its place); when it cannot be moved it is left as it is, nothing is written over it, and retain_unread says why and that the runtime's RETAIN values are not kept on disk while that build runs. Pass revision, the one get_runtimes_config gave: if the configuration has changed since that read (another client saved, or the file was changed by hand) the save is refused with 409 and words saying so, and nothing is saved or applied; read it again and decide again. A save without revision can overwrite a save made since the read. The answer's revision is that of what was saved.",
        method: "PUT",
        path: "/api/v1/projects/:id/runtimes",
        query: &[
            (
                "start",
                "cold to start every program this starts or replaces from its initial values, RETAIN variables included; leave it out to change running programs online. A runtime whose saved configuration is the one it runs is neither started nor replaced, and is kept as it is (changes.kept), unless load names it",
            ),
            (
                "revision",
                "the revision get_runtimes_config answered: the save is refused with 409, and nothing is saved or applied, if the configuration has changed since that read; left out, the save is made whatever is stored and can overwrite a save made since the read",
            ),
            (
                "load",
                "the id of the instance you are loading: it is loaded again even when what is saved for it is the configuration it runs, replaced in place by the same build and started as a new build of it is: changed online while it is in RUN (every value carried), a warm restart when it is not (RETAIN variables keep their values, the others take their initial values), cold with start=cold. Every variable forced in it is released, and it is put in RUN or left in STOP as its run says, whatever was asked of it by hand, so a program stopped by hand runs again when run is true. Without it a save of an unchanged runtime does nothing to it, start=cold included. An id that is no instance of the body is refused with 400 and nothing is saved",
            ),
        ],
        body: Some(runtimes_config_body),
        read_only: false,
        destructive: true,
    },
];

/// What a tool's route answers when it answers 2xx, for the tools that say it: the `body` of
/// the tool's result. A tool not named here says its answer's form in words only, in its
/// description.
///
/// Each is checked against what its route answers (`mcp_tests.rs`): an object whose members
/// are named here names every member the route gives, and every member said to be always there
/// is.
pub const ANSWERS: &[Answer] = &[
    Answer::of("get_health", health_answer),
    Answer::of("list_tags", tags_answer),
    Answer::of("read_tag_values", tag_values_answer),
    Answer::of("get_tag", tag_answer),
    Answer::of("list_projects", projects_answer),
    Answer::of("get_active_project", active_project_answer),
    Answer::of("get_project", project_answer),
    Answer::of("get_io_status", io_status_answer),
    Answer::of("list_runtimes", runtimes_answer),
];

/// The form of one tool's answer ([`ANSWERS`]).
pub struct Answer {
    /// The tool's name.
    pub tool: &'static str,
    /// The JSON Schema of what its route answers with a 2xx.
    pub form: fn() -> Value,
}

impl Answer {
    const fn of(tool: &'static str, form: fn() -> Value) -> Self {
        Self { tool, form }
    }
}

/// The form of the answer of the tool `name`, when it says one ([`ANSWERS`]).
pub fn answer_of(name: &str) -> Option<Value> {
    ANSWERS
        .iter()
        .find(|answer| answer.tool == name)
        .map(|answer| (answer.form)())
}

/// A tool's `outputSchema`: its result `{status, body}`, where `body` is `answer` when the
/// route answered 2xx.
///
/// A result is given whatever the route answered, and is marked `isError` when that was not
/// 2xx. The schema takes those results as well: a client that checks every result it is given
/// against the schema (the MCP TypeScript SDK checks one marked `isError` too) must not find a
/// route's refusal to be of the wrong form and give its own error in place of the reason.
fn result_form(answer: Value) -> Value {
    // Said in few words: the form is in every `tools/list`, and [`INSTRUCTIONS`] says once
    // what status and body are.
    json!({
        "type": "object",
        "properties": { "status": { "type": "integer" } },
        "required": ["status"],
        "anyOf": [
            // Answered: body is the route's answer.
            { "properties": { "status": { "maximum": 299 }, "body": answer }, "required": ["body"] },
            // Refused: body, when there is one, is the route's reason.
            { "properties": { "status": { "minimum": 300 } } },
            // The route's answer could not be read whole.
            { "properties": { "error": { "type": "string" } }, "required": ["error"] }
        ]
    })
}

fn health_answer() -> Value {
    json!({
        "type": "object",
        "properties": {
            "status": { "type": "string" },
            "service": { "type": "string" },
            "timestamp_ms": { "type": "integer", "description": "The server's clock, Unix time in ms" }
        },
        "required": ["status", "service", "timestamp_ms"]
    })
}

fn tag_answer() -> Value {
    json!({
        "type": "object",
        "properties": {
            "uri": { "type": "string" },
            "slot_id": { "type": "integer", "description": "Its slot on this node's tag bus" },
            "description": { "type": "string" },
            "engineering_units": { "type": "string", "description": "Empty when none were stated" },
            "retention_mode": { "enum": ["VOLATILE", "RETAIN", "PERSISTENT"] },
            "access_mode": { "enum": ["READ_ONLY", "WRITE_ONLY", "READ_WRITE"] }
        },
        "required": ["uri", "slot_id", "description", "engineering_units", "retention_mode", "access_mode"]
    })
}

fn tags_answer() -> Value {
    json!({ "type": "array", "items": tag_answer() })
}

fn tag_values_answer() -> Value {
    json!({
        "type": "object",
        "properties": {
            "timestamp_ms": { "type": "integer", "description": "When the values were read, Unix time in ms" },
            "batch_window_ms": { "type": "integer" },
            "updates": {
                "type": "array",
                "description": "One per tag, in the order of their URIs",
                "items": {
                    "type": "object",
                    "properties": {
                        "uri": { "type": "string" },
                        "slot_id": { "type": "integer", "description": "Left out for a tag of another device of the plant, and for a published STRING (type TEXT), which has no slot" },
                        "type": { "type": "string", "description": "The tag's declared type, or UNSPECIFIED; TEXT for a STRING a program publishes" },
                        "value": { "description": "A number or a boolean, or for type TEXT the text (null when the program gives none: its quality says why); null when the type is UNSPECIFIED or the number is one JSON cannot say (NaN, an infinity). A tag of another device of the plant gives what that device sent" },
                        "quality": { "enum": ["GOOD", "BAD", "UNCERTAIN"], "description": "The class of quality_name" },
                        "quality_code": { "type": "integer" },
                        "quality_name": { "type": "string" },
                        "timestamp_ns": { "type": "integer" }
                    },
                    "required": ["uri", "type", "value", "quality", "quality_code", "quality_name", "timestamp_ns"]
                }
            }
        },
        "required": ["timestamp_ms", "batch_window_ms", "updates"]
    })
}

fn projects_answer() -> Value {
    json!({ "type": "array", "items": { "type": "string" }, "description": "The id of each project stored" })
}

fn active_project_answer() -> Value {
    json!({
        "type": "object",
        "properties": {
            "project_id": { "type": ["string", "null"], "description": "null when no project is active" }
        },
        "required": ["project_id"]
    })
}

fn project_answer() -> Value {
    json!({
        "type": "object",
        "properties": {
            "id": { "type": "string", "description": "The id the project's file says" },
            "name": { "type": "string" },
            "version": { "type": "string" },
            "description": { "type": "string" },
            "author": { "type": "string" },
            "created_at_utc": { "type": "string" },
            "updated_at_utc": { "type": "string" },
            "project_id": { "type": "string", "description": "The id the project is stored as and addressed by" },
            "id_problem": { "type": "string", "description": "Only when id is not project_id: what differs" }
        },
        "required": ["id", "name", "version", "description", "author", "created_at_utc", "updated_at_utc", "project_id"]
    })
}

fn io_status_answer() -> Value {
    json!({
        "type": "object",
        "properties": {
            "source": { "type": ["string", "null"], "description": "The configuration file in effect" },
            "note": { "type": ["string", "null"], "description": "Why no field I/O is running, when none is" },
            "connections": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string" },
                        "driver": { "type": "string" },
                        "mode": { "enum": ["physical_hardware", "manual_simulation"], "description": "Whether samples come from hardware or explicit manual simulation" },
                        "state": { "enum": ["RUNNING", "CONFIG_ERROR", "STOPPED"] },
                        "detail": { "type": ["string", "null"], "description": "Why it is not running, when it is not" },
                        "tags": { "type": "array", "items": { "type": "string" }, "description": "The URIs of the tags it feeds" },
                        "poll_interval_ms": { "type": "integer" },
                        "cycle_timeout_ms": { "type": "integer" },
                        "cycles_completed": { "type": "integer" },
                        "last_cycle_unix_ms": { "type": ["integer", "null"], "description": "null until a poll cycle has finished" },
                        "last_cycle_error": { "type": ["string", "null"], "description": "Why the last cycle failed as a whole, when it did" },
                        "tags_good": { "type": ["integer", "null"], "description": "The tags read in the last cycle; null until one has finished" },
                        "faults": {
                            "type": "array",
                            "description": "The tags not read in the last cycle, and why",
                            "items": {
                                "type": "object",
                                "properties": { "uri": { "type": "string" }, "reason": { "type": "string" } },
                                "required": ["uri", "reason"]
                            }
                        }
                    },
                    "required": ["id", "driver", "mode", "state", "detail", "tags", "poll_interval_ms", "cycle_timeout_ms", "cycles_completed", "last_cycle_unix_ms", "last_cycle_error", "tags_good", "faults"]
                }
            }
        },
        "required": ["source", "note", "connections"]
    })
}

fn runtimes_answer() -> Value {
    // In parts: one `json!` of the whole is past the macro's depth.
    let count = || json!({ "type": ["integer", "null"] });
    let outputs = json!({
        "type": "array",
        "items": {
            "type": "object",
            "properties": {
                "tag": { "type": "string" },
                "variable": { "type": "string" },
                "safe": { "description": "The value the tag takes whenever the program is not running" },
                "written": { "description": "What the device last confirmed; null when nothing was confirmed yet" },
                "error": { "type": ["string", "null"], "description": "Why the last write was not confirmed" }
            },
            "required": ["tag", "variable", "safe", "written", "error"]
        }
    });
    let forced = json!({
        "type": ["array", "null"],
        "description": "The variables held at a value; null when nothing is known",
        "items": {
            "type": "object",
            "properties": { "variable": { "type": "string" }, "value": {} },
            "required": ["variable", "value"]
        }
    });
    let programs = json!({
        "type": "array",
        "description": "Left out for a runtime of one program in its implied task, and while nothing is known",
        "items": {
            "type": "object",
            "properties": { "name": { "type": "string" }, "version": { "type": "string" } },
            "required": ["name", "version"]
        }
    });
    let tasks = json!({
        "type": "array",
        "description": "Left out as programs is",
        "items": {
            "type": "object",
            "properties": {
                "name": { "type": "string" },
                "kind": { "type": "object", "description": "type (cycle, cyclic, startup or event) and what that kind takes" },
                "priority": { "type": "integer" },
                "programs": { "type": "array", "items": { "type": "string" } },
                "watchdog_ms": { "type": "integer" },
                "runs": { "type": "integer" },
                "overruns": { "type": "integer" },
                "preemptions": { "type": "integer" },
                "last_run_us": count(),
                "longest_run_us": count(),
                "run_age_us": count()
            },
            "required": ["name", "kind", "priority", "programs", "watchdog_ms", "runs", "overruns", "preemptions", "last_run_us", "longest_run_us", "run_age_us"]
        }
    });
    let data = json!({
        "type": "array",
        "description": "Its data blocks; left out for a runtime that has none",
        "items": {
            "type": "object",
            "properties": {
                "name": { "type": "string" },
                "type": { "type": "string" },
                "layout": { "type": "string" },
                "retain": { "type": "boolean" },
                "members": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "name": { "type": "string" },
                            "type": { "type": "string" },
                            "writer": { "type": ["string", "null"], "description": "The program that writes it, by its code or by a tag bound in it (an input or a setpoint into the member); null when none does" }
                        },
                        "required": ["name", "type", "writer"]
                    }
                }
            },
            "required": ["name", "type", "layout", "retain", "members"]
        }
    });
    let mut runtime = json!({
        "id": { "type": "string" },
        "project": { "type": ["string", "null"], "description": "The project it was started for; null when none was known then" },
        "module": { "type": "string" },
        "program": { "type": "string", "description": "Its program, or the names of its programs joined by ', '" },
        "version": { "type": "string" },
        "interval_ms": { "type": ["integer", "null"], "description": "null when it has no cyclic task" },
        "mode": { "enum": ["run", "stop", "fault", "unreachable"] },
        "reason": { "type": ["string", "null"], "description": "Why it is in fault, or unreachable" },
        "scans": { "type": ["integer", "null"], "description": "Since it was last put in run; null when nothing is known, which is not 0" },
        "last_scan_us": count(),
        "max_scan_us": count(),
        "overruns": count()
    });
    for (name, form) in [
        (
            "outputs_safe",
            json!({ "type": "boolean", "description": "Whether every output is confirmed at its safe value; it says something only while mode is not run" }),
        ),
        ("outputs", outputs),
        ("pid", count()),
        ("restarts", json!({ "type": "integer" })),
        ("forced", forced),
        (
            "forced_tags",
            json!({ "type": "array", "items": { "type": "string" } }),
        ),
        ("programs", programs),
        ("tasks", tasks),
        ("data", data),
    ] {
        runtime[name] = form;
    }
    json!({
        "type": "object",
        "properties": {
            "runtimes": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": runtime,
                    "required": ["id", "project", "module", "program", "version", "interval_ms", "mode", "reason", "scans", "last_scan_us", "max_scan_us", "overruns", "outputs_safe", "outputs", "pid", "restarts", "forced", "forced_tags"]
                }
            },
            "modules": {
                "type": "array",
                "description": "The runtime modules installed",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string" },
                        "provides": { "type": "string" },
                        "name": { "type": "string" },
                        "version": { "type": "string" },
                        "profile": { "description": "What the module can run, as it declares it" }
                    },
                    "required": ["id", "provides", "name", "version", "profile"]
                }
            },
            "problem": { "type": ["string", "null"], "description": "Why the active project's runtimes are not as configured, when they are not" }
        },
        "required": ["runtimes", "modules", "problem"]
    })
}

impl Tool {
    /// The tool as `tools/list` describes it.
    pub fn describe(&self) -> Value {
        let mut properties = Map::new();
        let mut required: Vec<Value> = Vec::new();
        for param in path_params(self.path) {
            let name = argument_name(param);
            properties.insert(name.to_string(), json!({ "type": "string" }));
            required.push(json!(name));
        }
        for (name, description) in self.query {
            properties.insert(
                name.to_string(),
                json!({ "type": "string", "description": description }),
            );
        }
        if let Some(body) = self.body {
            properties.insert("body".to_string(), body());
            required.push(json!("body"));
        }
        let mut described = json!({
            "name": self.name,
            "title": self.title,
            "description": self.description,
            "inputSchema": {
                "type": "object",
                "properties": properties,
                "required": required,
                "additionalProperties": false
            },
            "annotations": {
                "title": self.title,
                "readOnlyHint": self.read_only,
                "destructiveHint": self.destructive,
                "idempotentHint": self.read_only || self.method == "PUT",
                "openWorldHint": false
            }
        });
        if let Some(answer) = answer_of(self.name) {
            described["outputSchema"] = result_form(answer);
        }
        described
    }

    /// The HTTP request this tool's arguments mean, or why the arguments are wrong.
    fn request(&self, arguments: &Map<String, Value>) -> Result<Request<Body>, String> {
        let mut path = String::new();
        // The path's segments as given, before they are encoded.
        let mut given: Vec<&str> = Vec::new();
        for segment in self.path.split('/').skip(1) {
            path.push('/');
            match segment.strip_prefix(':') {
                Some(param) => {
                    let name = argument_name(param);
                    let value = arguments
                        .get(name)
                        .and_then(Value::as_str)
                        .filter(|v| !v.is_empty())
                        .ok_or_else(|| format!("'{name}' is required and must be a string"))?;
                    path.push_str(&percent_encode(value));
                    given.push(value);
                }
                None => {
                    path.push_str(segment);
                    given.push(segment);
                }
            }
        }
        if let Some((at, other)) = route_taken_instead(self.path, &given) {
            let param = self.path.split('/').skip(1).nth(at).unwrap_or_default();
            let name = argument_name(param.trim_start_matches(':'));
            let its_tool = TOOLS
                .iter()
                .find(|t| t.path == other && t.method == self.method)
                .map(|t| format!(" (the tool {} is the one for it)", t.name))
                .unwrap_or_default();
            return Err(format!(
                "'{}' is no {name} {} can ask for: {other} is another route of the API, and the \
                 request would reach it instead{its_tool}; nothing was sent",
                given[at], self.name
            ));
        }

        let mut query: Vec<String> = Vec::new();
        for (name, _) in self.query {
            if let Some(value) = arguments.get(*name) {
                let text = match value {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                };
                query.push(format!("{}={}", name, percent_encode(&text)));
            }
        }
        if !query.is_empty() {
            path.push('?');
            path.push_str(&query.join("&"));
        }

        let known = |key: &str| {
            key == "body"
                || self.query.iter().any(|(q, _)| *q == key)
                || path_params(self.path)
                    .iter()
                    .any(|p| argument_name(p) == key)
        };
        if let Some(unknown) = arguments.keys().find(|k| !known(k)) {
            return Err(format!("'{unknown}' is not an argument of {}", self.name));
        }

        let method = Method::from_bytes(self.method.as_bytes()).map_err(|e| e.to_string())?;
        let builder = Request::builder().method(method).uri(path);
        let request = match self.body {
            Some(_) => {
                let body = arguments
                    .get("body")
                    .ok_or_else(|| "'body' is required".to_string())?;
                builder
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body.to_string()))
            }
            None => builder.body(Body::empty()),
        };
        request.map_err(|e| e.to_string())
    }
}

/// The route of the core a path made from `pattern` goes to instead of `pattern`'s own, with
/// the place of the segment that sends it there: `given` is the path's segments as the
/// arguments gave them, and the router takes a path to the route that has a segment written
/// out where another has a parameter (`/api/v1/projects/active`, not `/api/v1/projects/:id`,
/// for the id `active`), whatever the method. `None` when the path goes to `pattern`'s route.
///
/// A segment is compared as given: one that is encoded on its way (it holds something other
/// than a letter, a digit, `-`, `_`, `.` or `~`) is no segment any route writes out. A route
/// that takes the rest of a path (`*rest`) has no segment written out in a parameter's place
/// that this looks at: none of the core's is beside a tool's route.
fn route_taken_instead(pattern: &str, given: &[&str]) -> Option<(usize, &'static str)> {
    let own: Vec<&str> = pattern.split('/').skip(1).collect();
    TOOLS
        .iter()
        .map(|t| t.path)
        .chain(NOT_TOOLS.iter().map(|n| n.path))
        .filter(|other| *other != pattern)
        .find_map(|other| {
            let theirs: Vec<&str> = other.split('/').skip(1).collect();
            if theirs.len() != given.len() || theirs.iter().any(|s| s.starts_with('*')) {
                return None;
            }
            let takes = theirs
                .iter()
                .zip(given)
                .all(|(segment, value)| segment.starts_with(':') || segment == value);
            // The first segment the two routes write differently decides: the one written out
            // is taken before the parameter.
            let at = own.iter().zip(&theirs).position(|(a, b)| a != b)?;
            (takes && own[at].starts_with(':') && !theirs[at].starts_with(':'))
                .then_some((at, other))
        })
}

fn percent_encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

// -----------------------------------------------------------------------------
// Endpoint
// -----------------------------------------------------------------------------

#[derive(Clone)]
struct McpState {
    api: Router,
    auth: Option<Arc<crate::auth::Auth>>,
    services: Option<Arc<crate::services::ServiceHost>>,
    /// Whether `tools/list` is the short one ([`SHORT_PATH`]).
    short: bool,
}

/// A route a service module declares, as a tool (ADR-011 §2.2): its arguments are the project
/// for a project route, the route's path parameters, its query parameters and its body.
struct ModuleTool {
    provides: String,
    version: String,
    decl: mythos_module::protocol::RouteDecl,
}

/// How deep a form a module says may nest ([`form_problem`]).
const FORM_DEPTH: usize = 32;

/// What stops `form`, the form a module says a route answers in, from being given to a client,
/// in words naming the place `at`; `None` when it is given.
///
/// A client compiles the `outputSchema` of every tool when it lists them, and one that does
/// not compile fails the listing whole. So a form is of these keywords only, each of the kind
/// JSON Schema gives it, and every schema in it an object: `type` (one of the seven types, or
/// a list of them), `enum`, `const`, `minimum`, `maximum`, `minItems`, `maxItems`, `minLength`,
/// `maxLength`, `required`, `properties`, `items`, `additionalProperties`, `anyOf`, `oneOf`,
/// `allOf`, `title`, `description`. Nothing that refers elsewhere (`$ref`, `$defs`, `$id`): the
/// form is given inside the form of the tool's result, where a reference to its own root
/// would point at another schema.
fn form_problem(form: &Value, at: &str, depth: usize) -> Option<String> {
    const TYPES: [&str; 7] = [
        "null", "boolean", "object", "array", "number", "integer", "string",
    ];
    let place = if at.is_empty() { "the form" } else { at };
    let Some(members) = form.as_object() else {
        return Some(format!("{place} is no object"));
    };
    if depth > FORM_DEPTH {
        return Some(format!("{place} is nested deeper than {FORM_DEPTH}"));
    }
    let wrong = |key: &str, what: &str| Some(format!("{place}: '{key}' is {what}"));
    let distinct = |list: &[Value]| {
        list.iter()
            .enumerate()
            .all(|(i, one)| !list[..i].contains(one))
    };
    for (key, value) in members {
        match key.as_str() {
            "title" | "description" => {
                if !value.is_string() {
                    return wrong(key, "no text");
                }
            }
            "type" => {
                let named = |v: &Value| v.as_str().is_some_and(|t| TYPES.contains(&t));
                let ok = named(value)
                    || value.as_array().is_some_and(|list| {
                        !list.is_empty() && list.iter().all(named) && distinct(list)
                    });
                if !ok {
                    return wrong(
                        key,
                        "neither one of the seven types of JSON Schema nor a list of them",
                    );
                }
            }
            "enum" => {
                if !value.as_array().is_some_and(|list| !list.is_empty()) {
                    return wrong(key, "no list of at least one value");
                }
            }
            "const" => {}
            "minimum" | "maximum" => {
                if !value.is_number() {
                    return wrong(key, "no number");
                }
            }
            "minItems" | "maxItems" | "minLength" | "maxLength" => {
                if !value.is_u64() {
                    return wrong(key, "no whole number of 0 or more");
                }
            }
            "required" => {
                let ok = value
                    .as_array()
                    .is_some_and(|list| list.iter().all(Value::is_string) && distinct(list));
                if !ok {
                    return wrong(key, "no list of names, each once");
                }
            }
            "properties" => {
                let Some(properties) = value.as_object() else {
                    return wrong(key, "no object");
                };
                for (name, schema) in properties {
                    let problem = form_problem(schema, &format!("{at}/{name}"), depth + 1);
                    if problem.is_some() {
                        return problem;
                    }
                }
            }
            "items" => {
                let problem = form_problem(value, &format!("{at}/[]"), depth + 1);
                if problem.is_some() {
                    return problem;
                }
            }
            "additionalProperties" => {
                if !value.is_boolean() {
                    let problem = form_problem(value, &format!("{at}/*"), depth + 1);
                    if problem.is_some() {
                        return problem;
                    }
                }
            }
            "anyOf" | "oneOf" | "allOf" => {
                let Some(list) = value.as_array().filter(|list| !list.is_empty()) else {
                    return wrong(key, "no list of at least one schema");
                };
                for (i, schema) in list.iter().enumerate() {
                    let problem = form_problem(schema, &format!("{at}/{key}[{i}]"), depth + 1);
                    if problem.is_some() {
                        return problem;
                    }
                }
            }
            other => {
                return Some(format!(
                    "{place}: '{}' is no keyword a form may use",
                    other.escape_debug()
                ))
            }
        }
    }
    None
}

impl ModuleTool {
    fn all(services: &crate::services::ServiceHost) -> Vec<ModuleTool> {
        let mut tools = Vec::new();
        for service in services.all() {
            let manifest = &service.module.manifest;
            for decl in &manifest.routes {
                if core_has(&decl.tool) {
                    tracing::warn!(
                        "module '{}' declares tool '{}', which the core already has; it is left out",
                        manifest.provides,
                        decl.tool
                    );
                    continue;
                }
                tools.push(ModuleTool {
                    provides: manifest.provides.clone(),
                    version: manifest.version.clone(),
                    decl: decl.clone(),
                });
            }
        }
        tools
    }

    fn project_scoped(&self) -> bool {
        self.decl.scope == mythos_module::protocol::RouteScope::Project
    }

    fn describe(&self) -> Value {
        let mut properties = Map::new();
        let mut required: Vec<Value> = Vec::new();
        if self.project_scoped() {
            properties.insert("project_id".into(), json!({ "type": "string" }));
            required.push(json!("project_id"));
        }
        // Path parameters are named as the core's tools name them (`:screen` is `screen_id`), so
        // a route that moves from the core into a module keeps its tool's arguments.
        for param in path_params(&self.decl.path) {
            let name = argument_name(param);
            properties.insert(name.to_string(), json!({ "type": "string" }));
            required.push(json!(name));
        }
        for (name, description) in &self.decl.query {
            properties.insert(
                name.clone(),
                json!({ "type": "string", "description": description }),
            );
        }
        if let Some(body) = &self.decl.body {
            properties.insert("body".into(), body.clone());
            required.push(json!("body"));
        }
        let role = crate::services::declared_role(&self.decl);
        let read_only = self.decl.method.eq_ignore_ascii_case("GET");
        let mut described = json!({
            "name": self.decl.tool,
            "title": self.decl.summary,
            "description": format!(
                "{} (module '{}' {}; needs the {role} role)",
                self.decl.summary, self.provides, self.version
            ),
            "inputSchema": {
                "type": "object",
                "properties": properties,
                "required": required,
                "additionalProperties": false
            },
            "annotations": {
                "title": self.decl.summary,
                "readOnlyHint": read_only,
                "destructiveHint": self.decl.method.eq_ignore_ascii_case("DELETE"),
                "idempotentHint": read_only || self.decl.method.eq_ignore_ascii_case("PUT"),
                "openWorldHint": false
            }
        });
        // The form the module says its route answers in: given as it is said, when it is one a
        // client can take ([`form_problem`]). Any other is left out, and the tool is listed
        // without it: a client compiles every form of the list before it gives any tool out, so
        // one form it cannot compile would leave it with no tool at all, the core's included.
        if let Some(answer) = &self.decl.answer {
            match form_problem(answer, "", 0) {
                None => described["outputSchema"] = result_form(answer.clone()),
                Some(problem) => tracing::warn!(
                    "module '{}' says the form of what '{}' answers in a way that is not given to a client ({problem}); it is left out",
                    self.provides,
                    self.decl.tool
                ),
            }
        }
        described
    }

    fn request(&self, arguments: &Map<String, Value>) -> Result<Request<Body>, String> {
        let text = |name: &str| -> Result<String, String> {
            match arguments.get(name) {
                Some(Value::String(s)) => Ok(s.clone()),
                Some(other) => Ok(other.to_string()),
                None => Err(format!("'{name}' is required")),
            }
        };
        let mut path = if self.project_scoped() {
            format!(
                "/api/v1/projects/{}/{}",
                percent_encode(&text("project_id")?),
                self.provides
            )
        } else {
            format!("/api/v1/m/{}", self.provides)
        };
        for segment in self.decl.path.split('/').skip(1) {
            path.push('/');
            match segment.strip_prefix(':') {
                Some(param) => path.push_str(&percent_encode(&text(argument_name(param))?)),
                None => path.push_str(segment),
            }
        }
        let query: Vec<String> = self
            .decl
            .query
            .iter()
            .filter_map(|(name, _)| {
                arguments.get(name).map(|v| {
                    let v = v
                        .as_str()
                        .map(str::to_string)
                        .unwrap_or_else(|| v.to_string());
                    format!("{}={}", percent_encode(name), percent_encode(&v))
                })
            })
            .collect();
        if !query.is_empty() {
            path.push('?');
            path.push_str(&query.join("&"));
        }
        let known = |key: &str| {
            key == "body"
                || (key == "project_id" && self.project_scoped())
                || self.decl.query.iter().any(|(q, _)| q == key)
                || path_params(&self.decl.path)
                    .iter()
                    .any(|param| argument_name(param) == key)
        };
        if let Some(unknown) = arguments.keys().find(|k| !known(k)) {
            return Err(format!(
                "'{unknown}' is not an argument of {}",
                self.decl.tool
            ));
        }
        let method = Method::from_bytes(self.decl.method.to_ascii_uppercase().as_bytes())
            .map_err(|e| e.to_string())?;
        let builder = Request::builder().method(method).uri(path);
        let request = match &self.decl.body {
            Some(_) => {
                let body = arguments.get("body").ok_or("'body' is required")?;
                builder
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body.to_string()))
            }
            None => builder.body(Body::empty()),
        };
        request.map_err(|e| e.to_string())
    }
}

/// The endpoint whose `tools/list` holds every tool.
pub const WHOLE_PATH: &str = "/mcp";

/// The endpoint whose `tools/list` holds only the tools that have no route of their own
/// ([`LOOKUP_TOOLS`], [`STEP_TOOLS`]): the ones that find, describe and run the others. A client
/// keeps the whole of `tools/list` before it does anything, so here it keeps four tools and
/// asks for the description of the ones it is about to use. A call is the same call at both.
pub const SHORT_PATH: &str = "/mcp/short";

/// The MCP routes ([`WHOLE_PATH`], [`SHORT_PATH`]), dispatching tools to `api`. With `auth`, a
/// client must send an access token (`Authorization: Bearer ...`) or a session cookie, and each
/// tool runs with that account's role: the credentials are passed on to the route the tool
/// calls.
pub fn router(
    api: Router,
    auth: Option<Arc<crate::auth::Auth>>,
    services: Option<Arc<crate::services::ServiceHost>>,
) -> Router {
    let endpoint = |path: &str, short: bool| {
        Router::new()
            .route(path, post(handle).get(no_stream).delete(no_stream))
            .with_state(McpState {
                api: api.clone(),
                auth: auth.clone(),
                services: services.clone(),
                short,
            })
    };
    endpoint(WHOLE_PATH, false).merge(endpoint(SHORT_PATH, true))
}

/// The headers of the MCP request that carry who sent it.
const CREDENTIAL_HEADERS: [header::HeaderName; 2] = [header::AUTHORIZATION, header::COOKIE];

/// This endpoint offers no server-initiated stream and keeps no sessions.
async fn no_stream() -> StatusCode {
    StatusCode::METHOD_NOT_ALLOWED
}

/// Whether a request's `Origin`, if it has one, is this machine.
fn origin_allowed(headers: &HeaderMap) -> bool {
    let Some(origin) = headers.get(header::ORIGIN) else {
        return true;
    };
    let Ok(origin) = origin.to_str() else {
        return false;
    };
    let host_of = |authority: &str| -> String {
        let authority = authority.trim();
        if let Some(rest) = authority.strip_prefix('[') {
            return rest.split(']').next().unwrap_or("").to_ascii_lowercase();
        }
        authority
            .rsplit_once(':')
            .map(|(h, _)| h)
            .unwrap_or(authority)
            .to_ascii_lowercase()
    };
    let origin_host = host_of(origin.split("://").nth(1).unwrap_or(origin));
    if matches!(origin_host.as_str(), "localhost" | "127.0.0.1" | "::1") {
        return true;
    }
    headers
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .map(|host| host_of(host) == origin_host)
        .unwrap_or(false)
}

fn rpc_error(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message.into() } })
}

fn rpc_result(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

async fn handle(State(state): State<McpState>, headers: HeaderMap, body: String) -> Response {
    if !origin_allowed(&headers) {
        return (StatusCode::FORBIDDEN, "Origin not allowed").into_response();
    }
    if let Some(auth) = &state.auth {
        if crate::api::auth::identify(auth, &headers).is_none() {
            let mut response = (
                StatusCode::UNAUTHORIZED,
                "MythOS requires an access token: create one in Settings > Account and send it as \
                 'Authorization: Bearer <token>'",
            )
                .into_response();
            response
                .headers_mut()
                .insert(header::WWW_AUTHENTICATE, "Bearer".parse().unwrap());
            return response;
        }
    }
    let credentials: Vec<(header::HeaderName, header::HeaderValue)> = CREDENTIAL_HEADERS
        .iter()
        .filter_map(|name| headers.get(name).map(|v| (name.clone(), v.clone())))
        .collect();
    let message: Value = match serde_json::from_str(&body) {
        Ok(message) => message,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(rpc_error(Value::Null, -32700, format!("parse error: {e}"))),
            )
                .into_response()
        }
    };

    match message {
        Value::Array(messages) => {
            let mut answers = Vec::new();
            for message in messages {
                if let Some(answer) = answer(&state, &credentials, message).await {
                    answers.push(answer);
                }
            }
            if answers.is_empty() {
                StatusCode::ACCEPTED.into_response()
            } else {
                Json(Value::Array(answers)).into_response()
            }
        }
        message => match answer(&state, &credentials, message).await {
            Some(answer) => Json(answer).into_response(),
            // A notification or a response: accepted, nothing to say.
            None => StatusCode::ACCEPTED.into_response(),
        },
    }
}

/// The answer to one JSON-RPC message, or `None` for a notification or a response.
async fn answer(
    state: &McpState,
    credentials: &[(header::HeaderName, header::HeaderValue)],
    message: Value,
) -> Option<Value> {
    let Some(method) = message.get("method").and_then(Value::as_str) else {
        // A response to something this server asked; it asks nothing.
        return None;
    };
    let id = message.get("id").cloned()?;
    let params = message.get("params").cloned().unwrap_or(json!({}));

    Some(match method {
        "initialize" => {
            let requested = params.get("protocolVersion").and_then(Value::as_str);
            let version = requested
                .filter(|v| PROTOCOL_VERSIONS.contains(v))
                .unwrap_or(PROTOCOL_VERSIONS[0]);
            rpc_result(
                id,
                json!({
                    "protocolVersion": version,
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": {
                        "name": "mythos",
                        "title": "MythOS",
                        "version": env!("CARGO_PKG_VERSION")
                    },
                    "instructions": format!("{INSTRUCTIONS}{}", if state.short { INSTRUCTIONS_SHORT } else { "" })
                }),
            )
        }
        "ping" => rpc_result(id, json!({})),
        "tools/list" => {
            let tools = if state.short {
                own_tools()
            } else {
                every_tool(state)
            };
            rpc_result(id, json!({ "tools": tools }))
        }
        "tools/call" => {
            let Some(name) = params.get("name").and_then(Value::as_str) else {
                return Some(rpc_error(id, -32602, "tools/call needs a tool 'name'"));
            };
            let arguments = match params.get("arguments") {
                None | Some(Value::Null) => Map::new(),
                Some(Value::Object(map)) => map.clone(),
                Some(_) => return Some(rpc_error(id, -32602, "'arguments' must be an object")),
            };
            if let Some(tool) = step_tool(name) {
                return Some(rpc_result(
                    id,
                    run_steps(state, credentials, tool, &arguments).await,
                ));
            }
            if let Some(tool) = lookup_tool(name) {
                return Some(rpc_result(id, tool.answer(state, &arguments)));
            }
            let Some(tool) = Found::named(state, name) else {
                return Some(rpc_error(id, -32602, format!("unknown tool '{name}'")));
            };
            rpc_result(id, call(state, credentials, tool.request(&arguments)).await)
        }
        other => rpc_error(id, -32601, format!("method '{other}' is not supported")),
    })
}

/// What `initialize` says of the server at either endpoint.
const INSTRUCTIONS: &str =
    "MythOS is a SCADA controller. Projects hold field I/O configurations, data types and the \
    data of service modules such as the HMI's screens; one project is active and its \
    connections feed the tags. Only a tag whose quality_name is GOOD has a current value: never \
    report a value with any other quality as a measurement. Saving an I/O configuration or \
    activating a project changes what the controller reads at once. To spend fewer round \
    trips, run several tools in one call with read_steps (reading tools only) or run_steps, \
    and give a step a select so that only the values needed come back. The result of a \
    tool that has a route is {status, body}: the HTTP status the route answered, and its \
    answer ({status, error} when the answer could not be read whole; words only when the \
    call was refused before it was sent). Where such a tool gives an outputSchema, that says the form of body when the \
    status is 2xx (otherwise body is the route's reason), so a select can be written before \
    the tool was ever called.";

/// What it adds at [`SHORT_PATH`].
const INSTRUCTIONS_SHORT: &str =
    " This endpoint lists only the tools that find, describe and run the others. find_tools \
    lists the tools there are; describe_tools gives a tool's description and the schema of its \
    arguments: read it before the tool's first use, for it says what the tool's answer means \
    and what must not be read into it; read_steps and run_steps run the tools, one or several \
    in a call.";

/// Every tool as `tools/list` of [`WHOLE_PATH`] describes it: the core's, each one a service
/// module declares, and the ones with no route of their own ([`own_tools`]).
fn every_tool(state: &McpState) -> Vec<Value> {
    let mut tools: Vec<Value> = TOOLS.iter().map(Tool::describe).collect();
    if let Some(services) = &state.services {
        tools.extend(ModuleTool::all(services).iter().map(ModuleTool::describe));
    }
    tools.extend(own_tools());
    tools
}

/// The tools with no route of their own, described: all that `tools/list` of [`SHORT_PATH`]
/// holds.
fn own_tools() -> Vec<Value> {
    LOOKUP_TOOLS
        .iter()
        .map(LookupTool::describe)
        .chain(STEP_TOOLS.iter().map(StepTool::describe))
        .collect()
}

/// A tool that tells of the tools there are: no route of its own, it reads what `tools/list`
/// of [`WHOLE_PATH`] would say and changes nothing.
#[derive(Debug, Clone, Copy)]
pub struct LookupTool {
    pub name: &'static str,
    pub title: &'static str,
    pub description: &'static str,
}

const FIND_TOOLS: &str = "find_tools";
const DESCRIBE_TOOLS: &str = "describe_tools";

/// The most words one call of `find_tools` looks for, and the most names one call of
/// `describe_tools` takes: each is looked for in every tool, so a call's work is bounded by
/// them and not by how long a body may be.
pub const MAX_WORDS: usize = 16;
pub const MAX_NAMES: usize = 128;

/// The tools that tell of the others.
pub const LOOKUP_TOOLS: &[LookupTool] = &[
    LookupTool {
        name: FIND_TOOLS,
        title: "List the tools, or the ones having given words",
        description: "The tools of this server, each with its name, its title and whether it is marked read only (read_steps runs only those). With words (at most 16), only the tools whose name, title or description holds every one of them, upper and lower case alike and as part of a longer word too (\"set\" finds \"reset\"); when no tool holds them the list is empty. A title is not a description: use describe_tools before a tool's first use.",
    },
    LookupTool {
        name: DESCRIBE_TOOLS,
        title: "Describe tools by name",
        description: "Each named tool as tools/list of /mcp describes it: its description, the schema of its arguments and its annotations. A tool's description says what its answer means and what must not be read into it: read it before the tool's first use. At most 128 names in a call. A name that is no tool of this server refuses the call whole and says which; nothing is described in its place.",
    },
];

fn lookup_tool(name: &str) -> Option<&'static LookupTool> {
    LOOKUP_TOOLS.iter().find(|t| t.name == name)
}

/// A call that is refused before anything is done: the reason as the result's text.
fn refused(message: impl Into<String>) -> Value {
    json!({
        "content": [{ "type": "text", "text": message.into() }],
        "isError": true
    })
}

impl LookupTool {
    pub fn describe(&self) -> Value {
        let (properties, required) = if self.name == FIND_TOOLS {
            (
                json!({
                    "words": {
                        "type": "string",
                        "description": format!("At most {MAX_WORDS} words with spaces between them; left out, every tool is listed")
                    }
                }),
                json!([]),
            )
        } else {
            (
                json!({
                    "names": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": MAX_NAMES,
                        "items": { "type": "string" },
                        "description": "The names of the tools to describe, as find_tools lists them"
                    }
                }),
                json!(["names"]),
            )
        };
        json!({
            "name": self.name,
            "title": self.title,
            "description": self.description,
            "inputSchema": {
                "type": "object",
                "properties": properties,
                "required": required,
                "additionalProperties": false
            },
            "annotations": {
                "title": self.title,
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        })
    }

    /// The tool's result for `arguments`.
    fn answer(&self, state: &McpState, arguments: &Map<String, Value>) -> Value {
        let tools = every_tool(state);
        let answered = if self.name == FIND_TOOLS {
            found_tools(&tools, arguments)
        } else {
            described_tools(tools, arguments)
        };
        match answered {
            Ok(tools) => tool_result(json!({ "tools": tools }), false),
            Err(message) => refused(message),
        }
    }
}

/// What `find_tools` lists of `tools` (each as `tools/list` describes it) for `arguments`.
fn found_tools(tools: &[Value], arguments: &Map<String, Value>) -> Result<Vec<Value>, String> {
    if let Some(unknown) = arguments.keys().find(|name| *name != "words") {
        return Err(format!("'{unknown}' is not an argument of {FIND_TOOLS}"));
    }
    let words: Vec<String> = match arguments.get("words") {
        None => Vec::new(),
        Some(Value::String(words)) => {
            // Counted before any is kept: a body of a million words is refused by counting.
            if words.split_whitespace().nth(MAX_WORDS).is_some() {
                return Err(format!(
                    "'words' holds more than the {MAX_WORDS} words one call looks for"
                ));
            }
            words
                .split_whitespace()
                .map(|word| word.to_lowercase())
                .collect()
        }
        Some(other) => return Err(format!("'words' must be text, not {other}")),
    };
    let text_of = |tool: &Value| -> String {
        ["name", "title", "description"]
            .iter()
            .filter_map(|member| tool[*member].as_str())
            .collect::<Vec<_>>()
            .join("\n")
            .to_lowercase()
    };
    Ok(tools
        .iter()
        .filter(|tool| {
            let text = text_of(tool);
            words.iter().all(|word| text.contains(word.as_str()))
        })
        .map(|tool| {
            json!({
                "name": tool["name"],
                "title": tool["title"],
                "read_only": tool["annotations"]["readOnlyHint"]
            })
        })
        .collect())
}

/// What `describe_tools` gives of `tools` for `arguments`: each named tool once, in the order
/// named.
fn described_tools(
    tools: Vec<Value>,
    arguments: &Map<String, Value>,
) -> Result<Vec<Value>, String> {
    if let Some(unknown) = arguments.keys().find(|name| *name != "names") {
        return Err(format!(
            "'{unknown}' is not an argument of {DESCRIBE_TOOLS}"
        ));
    }
    let Some(Value::Array(asked)) = arguments.get("names") else {
        return Err("'names' is required and must be an array".into());
    };
    if asked.is_empty() {
        return Err("'names' holds no name".into());
    }
    if asked.len() > MAX_NAMES {
        return Err(format!(
            "{} names are more than the {MAX_NAMES} one call describes",
            asked.len()
        ));
    }
    let mut names: Vec<&str> = Vec::with_capacity(asked.len());
    for name in asked {
        let Value::String(name) = name else {
            return Err(format!("a name must be text, not {name}"));
        };
        if !names.contains(&name.as_str()) {
            names.push(name);
        }
    }
    let unknown: Vec<String> = names
        .iter()
        .filter(|name| !tools.iter().any(|tool| tool["name"] == **name))
        .map(|name| format!("'{name}'"))
        .collect();
    if !unknown.is_empty() {
        return Err(format!(
            "{} {} of this server ({FIND_TOOLS} lists them); nothing was described",
            unknown.join(", "),
            if unknown.len() == 1 {
                "is no tool"
            } else {
                "are no tools"
            }
        ));
    }
    Ok(names
        .iter()
        .filter_map(|name| tools.iter().find(|tool| tool["name"] == **name).cloned())
        .collect())
}

/// Whether the core has a tool of this name, a route's or one with no route: a module that
/// declares it is left out, since a call of the name is always the core's.
fn core_has(name: &str) -> bool {
    TOOLS.iter().any(|t| t.name == name) || step_tool(name).is_some() || lookup_tool(name).is_some()
}

/// A tool found by its name: one of the core's routes, or one a service module declares.
enum Found {
    Core(&'static Tool),
    Module(Box<ModuleTool>),
}

impl Found {
    fn named(state: &McpState, name: &str) -> Option<Found> {
        if let Some(tool) = TOOLS.iter().find(|t| t.name == name) {
            return Some(Found::Core(tool));
        }
        state
            .services
            .as_deref()
            .map(ModuleTool::all)
            .unwrap_or_default()
            .into_iter()
            .find(|t| t.decl.tool == name)
            .map(|tool| Found::Module(Box::new(tool)))
    }

    /// Whether the tool changes nothing, as `tools/list` says of it (`readOnlyHint`).
    fn read_only(&self) -> bool {
        match self {
            Found::Core(tool) => tool.read_only,
            Found::Module(tool) => tool.decl.method.eq_ignore_ascii_case("GET"),
        }
    }

    fn request(&self, arguments: &Map<String, Value>) -> Result<Request<Body>, String> {
        match self {
            Found::Core(tool) => tool.request(arguments),
            Found::Module(tool) => tool.request(arguments),
        }
    }
}

/// The most of a route's answer a tool reads.
const ANSWER_LIMIT: usize = 16 * 1024 * 1024;

/// A route's answer body as a tool gives it: `None` for an empty one, the text for one that is
/// not JSON. An error when it could not be read whole (longer than `limit`, or broken off):
/// never an empty one in its place.
async fn answer_body(body: Body, limit: usize) -> Result<Option<Value>, String> {
    let bytes = axum::body::to_bytes(body, limit).await.map_err(|_| {
        format!(
            "the route's answer could not be read: it is longer than the {limit} bytes a tool \
             reads, or it broke off"
        )
    })?;
    Ok(if bytes.is_empty() {
        None
    } else {
        Some(
            serde_json::from_slice(&bytes)
                .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned())),
        )
    })
}

/// Send a tool's request through the API router as the caller: the status the route answered
/// and its body ([`answer_body`]).
async fn send(
    state: &McpState,
    credentials: &[(header::HeaderName, header::HeaderValue)],
    mut request: Request<Body>,
) -> (StatusCode, Result<Option<Value>, String>) {
    for (name, value) in credentials {
        request.headers_mut().insert(name.clone(), value.clone());
    }
    let response = match state.api.clone().oneshot(request).await {
        Ok(response) => response,
        Err(never) => match never {},
    };
    let status = response.status();
    (
        status,
        answer_body(response.into_body(), ANSWER_LIMIT).await,
    )
}

/// A tool's result: `structured` as it is and as text, the text without the spaces and line
/// breaks of a printed form (a client that reads the text pays for each of them).
fn tool_result(structured: Value, is_error: bool) -> Value {
    json!({
        "content": [{
            "type": "text",
            "text": serde_json::to_string(&structured).unwrap_or_default()
        }],
        "structuredContent": structured,
        "isError": is_error
    })
}

/// Run a tool: send its request through the API router and report what the route answered.
async fn call(
    state: &McpState,
    credentials: &[(header::HeaderName, header::HeaderValue)],
    request: Result<Request<Body>, String>,
) -> Value {
    let request = match request {
        Ok(request) => request,
        Err(message) => {
            return json!({
                "content": [{ "type": "text", "text": message }],
                "isError": true
            })
        }
    };
    match send(state, credentials, request).await {
        // A call of one tool says an empty answer as `null`, as it always has.
        (status, Ok(body)) => tool_result(
            json!({ "status": status.as_u16(), "body": body.unwrap_or(Value::Null) }),
            !status.is_success(),
        ),
        (status, Err(unread)) => {
            tool_result(json!({ "status": status.as_u16(), "error": unread }), true)
        }
    }
}

/// The most steps one call of a step tool runs.
pub const MAX_STEPS: usize = 32;

/// A tool that runs several tools in one call ([`run_steps`]): no route of its own, each step
/// is a tool of `tools/list` sent through its route as the caller.
#[derive(Debug, Clone, Copy)]
pub struct StepTool {
    pub name: &'static str,
    pub title: &'static str,
    /// Whether it runs only tools that change nothing.
    pub read_only: bool,
    pub description: &'static str,
}

/// What both step tools say of a call's form and its answer.
const STEPS_FORM: &str =
    "Each step names a tool of this server and its arguments, as a call of that tool would give \
    them; the steps run in the order given, each through the tool's own route with the \
    caller's role, so a step answers exactly what its tool answers. An argument (at any \
    depth) may be taken from an earlier step's answer instead of written out: give \
    {\"$step\": \"<id>\", \"path\": \"<JSON Pointer>\"} in its place, the pointer read in \
    that step's {status, body} (\"/body/project_id\"; left out, the whole of it; an answer \
    with no body has no body member, so a pointer into it finds nothing). A step's id is the \
    one it gives, else its position from 0 as text. A step's select, a map of a name to a \
    JSON Pointer into its {status, body}, makes the answer of a step that succeeded carry \
    only those values instead of the body: ask for what the next decision needs, not the \
    whole answer. A step whose route answered other than 2xx gives its body whole, select or \
    not: it is the route's reason. Nothing is put in place of what is not there: a pointer \
    in an argument that finds nothing, or that names a step which did not succeed or did not \
    run, refuses that step with the reason and sends nothing; a selected pointer that finds \
    nothing is listed in the step's missing (left out when none is), never given as null. A \
    step that does not succeed (its route answered other than 2xx, its answer could not be \
    read whole, or it could not be sent) stops the run, and each later step says not_run \
    with why; with on_error \"continue\" the later steps run all the same. Before anything \
    runs, every step's tool must be one with a route (not a step tool, find_tools or \
    describe_tools) and every id its own: otherwise the \
    call is refused and nothing is run. The answer lists each step with its id and tool, and \
    its status with its body (left out when the route answered none) or selected and \
    missing, or its error or not_run; complete is true only when every step succeeded.";

/// The step tools.
pub const STEP_TOOLS: &[StepTool] = &[
    StepTool {
        name: "read_steps",
        title: "Run several reading tools in one call",
        read_only: true,
        description: "Several reading tools run in one call: fewer round trips, and with select only the values asked for come back. Every step's tool must be marked read only (readOnlyHint in tools/list, read_only in find_tools; what such a tool does is what its own description says: watch_runtime, for one, registers a watch list); a call naming a tool that is not is refused whole and nothing is run (use run_steps for those).",
    },
    StepTool {
        name: "run_steps",
        title: "Run several tools in one call",
        read_only: false,
        description: "Several tools run in one call, changing ones included: what each step changes is changed as a call of its tool would, at once, and is not undone when a later step does not succeed.",
    },
];

fn step_tool(name: &str) -> Option<&'static StepTool> {
    STEP_TOOLS.iter().find(|t| t.name == name)
}

impl StepTool {
    pub fn describe(&self) -> Value {
        json!({
            "name": self.name,
            "title": self.title,
            // Both step tools are in every `tools/list`: the form is said once, by the first.
            "description": if self.name == STEP_TOOLS[0].name {
                format!("{} At most {MAX_STEPS} steps. {STEPS_FORM}", self.description)
            } else {
                format!(
                    "{} At most {MAX_STEPS} steps. The form of a call and of its answer is the \
                     one {} describes.",
                    self.description, STEP_TOOLS[0].name
                )
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "steps": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": MAX_STEPS,
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": { "type": "string", "description": "A name for this step, to refer to its answer by; left out, its position from 0" },
                                "tool": { "type": "string", "description": "The name of a tool of this server" },
                                "arguments": { "type": "object", "description": "The tool's arguments; left out, none" },
                                "select": {
                                    "type": "object",
                                    "additionalProperties": { "type": "string" },
                                    "description": "A name to a JSON Pointer into this step's {status, body}; the answer then carries these values instead of the body"
                                }
                            },
                            "required": ["tool"],
                            "additionalProperties": false
                        }
                    },
                    "on_error": {
                        "type": "string",
                        "enum": ["stop", "continue"],
                        "description": "What a step that does not succeed means for the steps after it; left out, stop"
                    }
                },
                "required": ["steps"],
                "additionalProperties": false
            },
            // What the words above say of the answer, as a form. A call refused whole gives
            // words only (isError), and no result of this form.
            "outputSchema": {
                "type": "object",
                "properties": {
                    "steps": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": { "type": "string" },
                                "tool": { "type": "string" },
                                "status": { "type": "integer" },
                                "body": {},
                                "selected": { "type": "object" },
                                "missing": { "type": "array", "items": { "type": "string" } },
                                "error": { "type": "string" },
                                "not_run": { "type": "string" }
                            },
                            "required": ["id", "tool"]
                        }
                    },
                    "complete": { "type": "boolean" }
                },
                "required": ["steps", "complete"]
            },
            "annotations": {
                "title": self.title,
                "readOnlyHint": self.read_only,
                "destructiveHint": !self.read_only,
                "idempotentHint": self.read_only,
                "openWorldHint": false
            }
        })
    }
}

/// One step of a call, as read from its arguments.
struct Step {
    id: String,
    name: String,
    tool: Found,
    arguments: Map<String, Value>,
    select: Option<Vec<(String, String)>>,
}

/// The steps a call of `tool` asks for, or why it is refused whole: a step that is not of the
/// form, a tool that is not one, a reading call naming a tool that changes something, an id
/// given twice.
fn steps_asked(
    state: &McpState,
    tool: &StepTool,
    arguments: &Map<String, Value>,
) -> Result<(Vec<Step>, bool), String> {
    for name in arguments.keys() {
        if name != "steps" && name != "on_error" {
            return Err(format!("unknown argument '{name}'"));
        }
    }
    let go_on = match arguments.get("on_error") {
        None => false,
        Some(Value::String(s)) if s == "stop" => false,
        Some(Value::String(s)) if s == "continue" => true,
        Some(other) => return Err(format!("on_error is \"stop\" or \"continue\", not {other}")),
    };
    let Some(Value::Array(asked)) = arguments.get("steps") else {
        return Err("'steps' is required and must be an array".into());
    };
    if asked.is_empty() {
        return Err("'steps' holds no step".into());
    }
    if asked.len() > MAX_STEPS {
        return Err(format!(
            "{} steps are more than the {MAX_STEPS} one call runs",
            asked.len()
        ));
    }
    let mut steps: Vec<Step> = Vec::with_capacity(asked.len());
    for (position, asked) in asked.iter().enumerate() {
        let Value::Object(asked) = asked else {
            return Err(format!("step {position} is not an object"));
        };
        for name in asked.keys() {
            if !["id", "tool", "arguments", "select"].contains(&name.as_str()) {
                return Err(format!("step {position} has an unknown member '{name}'"));
            }
        }
        let id = match asked.get("id") {
            None => position.to_string(),
            Some(Value::String(id)) if !id.is_empty() => id.clone(),
            Some(other) => {
                return Err(format!(
                    "the id of step {position} must be text that is not empty, not {other}"
                ))
            }
        };
        let Some(Value::String(name)) = asked.get("tool") else {
            return Err(format!("step '{id}' names no tool"));
        };
        let Some(found) = Found::named(state, name) else {
            return Err(if step_tool(name).is_some() {
                format!("step '{id}' names '{name}': a step is one tool, never a run of steps")
            } else if lookup_tool(name).is_some() {
                format!(
                    "step '{id}' names '{name}', which has no route to run as a step: call it \
                     by itself"
                )
            } else {
                format!("step '{id}' names '{name}', which is no tool of this server")
            });
        };
        if tool.read_only && !found.read_only() {
            return Err(format!(
                "step '{id}' names '{name}', which is not a reading tool: {} runs only tools \
                 marked read only, so nothing was run (run_steps runs the others)",
                tool.name
            ));
        }
        let arguments = match asked.get("arguments") {
            None | Some(Value::Null) => Map::new(),
            Some(Value::Object(map)) => map.clone(),
            Some(_) => return Err(format!("the arguments of step '{id}' must be an object")),
        };
        let select = match asked.get("select") {
            None | Some(Value::Null) => None,
            Some(Value::Object(map)) => {
                let mut select = Vec::with_capacity(map.len());
                for (name, pointer) in map {
                    let Value::String(pointer) = pointer else {
                        return Err(format!(
                            "select '{name}' of step '{id}' must be a JSON Pointer as text"
                        ));
                    };
                    if !pointer.is_empty() && !pointer.starts_with('/') {
                        return Err(format!(
                            "select '{name}' of step '{id}' is '{pointer}': a JSON Pointer is \
                             empty or starts with '/'"
                        ));
                    }
                    select.push((name.clone(), pointer.clone()));
                }
                Some(select)
            }
            Some(_) => return Err(format!("the select of step '{id}' must be an object")),
        };
        steps.push(Step {
            id,
            name: name.clone(),
            tool: found,
            arguments,
            select,
        });
    }
    // An id given, or one that is another step's position, twice: an answer referred to by it
    // would be one of two.
    for (position, step) in steps.iter().enumerate() {
        if steps[..position]
            .iter()
            .any(|earlier| earlier.id == step.id)
        {
            return Err(format!("two steps have the id '{}'", step.id));
        }
    }
    Ok((steps, go_on))
}

/// What became of a step, for the steps after it to take arguments from.
struct Answered {
    id: String,
    /// Whether it was sent, its route answered 2xx and its answer was read.
    succeeded: bool,
    /// Its `{status, body}` (no `body` when the route answered none), kept when it succeeded
    /// and a later step refers to it.
    answer: Option<Value>,
}

/// The ids the references in `value` name ([`with_references`]).
fn referred_to<'a>(value: &'a Value, ids: &mut Vec<&'a str>) {
    match value {
        Value::Object(map) => {
            if let Some(Value::String(id)) = map.get("$step") {
                ids.push(id);
            }
            map.values().for_each(|value| referred_to(value, ids));
        }
        Value::Array(items) => items.iter().for_each(|item| referred_to(item, ids)),
        _ => {}
    }
}

/// The arguments of a step with its references replaced ([`with_references`]), or why the
/// step is not sent. What a reference brought is checked as a request body is at the door
/// (`crate::api::raw_value`): the step's request is sent past that door, and an answer is not
/// a body that went through it.
fn arguments_of(step: &Step, answered: &[Answered]) -> Result<Map<String, Value>, String> {
    let asked = Value::Object(step.arguments.clone());
    let resolved = with_references(&asked, answered)?;
    let mut named = Vec::new();
    referred_to(&asked, &mut named);
    if !named.is_empty() {
        let bytes = serde_json::to_vec(&resolved).map_err(|e| e.to_string())?;
        crate::api::raw_value::refuse_in_file("what a reference of this step brought", &bytes)?;
    }
    match resolved {
        Value::Object(arguments) => Ok(arguments),
        _ => Err("the arguments must be an object".to_string()),
    }
}

/// `value` with every `{"$step": id, "path": pointer}` in it replaced by what the pointer finds
/// in that step's answer, or why one could not be.
fn with_references(value: &Value, answered: &[Answered]) -> Result<Value, String> {
    match value {
        Value::Object(map) if map.contains_key("$step") => {
            if map.keys().any(|k| k != "$step" && k != "path") {
                return Err("a reference to a step holds only \"$step\" and \"path\"".to_string());
            }
            let Some(Value::String(id)) = map.get("$step") else {
                return Err("\"$step\" must be the id of a step, as text".to_string());
            };
            let pointer = match map.get("path") {
                None => "",
                Some(Value::String(pointer)) => pointer.as_str(),
                Some(_) => return Err("\"path\" must be a JSON Pointer as text".to_string()),
            };
            let Some(step) = answered.iter().find(|a| &a.id == id) else {
                return Err(format!(
                    "it refers to step '{id}', which is not a step before it"
                ));
            };
            let Some(answer) = step.answer.as_ref().filter(|_| step.succeeded) else {
                return Err(format!("it refers to step '{id}', which did not succeed"));
            };
            answer
                .pointer(pointer)
                .cloned()
                .ok_or_else(|| format!("'{pointer}' is not in the answer of step '{id}'"))
        }
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (name, value) in map {
                out.insert(name.clone(), with_references(value, answered)?);
            }
            Ok(Value::Object(out))
        }
        Value::Array(items) => items
            .iter()
            .map(|item| with_references(item, answered))
            .collect::<Result<Vec<_>, _>>()
            .map(Value::Array),
        other => Ok(other.clone()),
    }
}

/// Run the steps a call of `tool` asks for ([`STEPS_FORM`]).
async fn run_steps(
    state: &McpState,
    credentials: &[(header::HeaderName, header::HeaderValue)],
    tool: &StepTool,
    arguments: &Map<String, Value>,
) -> Value {
    let (steps, go_on) = match steps_asked(state, tool, arguments) {
        Ok(asked) => asked,
        Err(message) => {
            return json!({
                "content": [{ "type": "text", "text": message }],
                "isError": true
            })
        }
    };
    // The steps a later one refers to: only their answers are kept beyond their report.
    let mut named = Vec::new();
    for step in &steps {
        step.arguments
            .values()
            .for_each(|value| referred_to(value, &mut named));
    }
    let mut answered: Vec<Answered> = Vec::with_capacity(steps.len());
    let mut reports: Vec<Value> = Vec::with_capacity(steps.len());
    // The first step that did not succeed, while the run stops at one.
    let mut stopped_by: Option<String> = None;
    for step in &steps {
        let mut report = Map::new();
        report.insert("id".into(), json!(step.id));
        report.insert("tool".into(), json!(step.name));
        let mut succeeded = false;
        let mut kept = None;
        if let Some(by) = &stopped_by {
            report.insert(
                "not_run".into(),
                json!(format!("step '{by}' did not succeed")),
            );
        } else {
            let request =
                arguments_of(step, &answered).and_then(|arguments| step.tool.request(&arguments));
            match request {
                Err(why) => {
                    report.insert("error".into(), json!(why));
                }
                Ok(request) => {
                    let (status, body) = send(state, credentials, request).await;
                    report.insert("status".into(), json!(status.as_u16()));
                    match body {
                        Err(unread) => {
                            report.insert("error".into(), json!(unread));
                        }
                        Ok(body) => {
                            succeeded = status.is_success();
                            // An answer with no body has no `body`: a pointer into it finds
                            // nothing, as into any member that is not there.
                            let mut answer = Map::new();
                            answer.insert("status".into(), json!(status.as_u16()));
                            if let Some(body) = body {
                                answer.insert("body".into(), body);
                            }
                            let answer = Value::Object(answer);
                            match &step.select {
                                // What a route says of a request it did not take is its
                                // reason: given whole, whatever was to be selected.
                                Some(select) if succeeded => {
                                    let mut selected = Map::new();
                                    let mut missing = Vec::new();
                                    for (name, pointer) in select {
                                        match answer.pointer(pointer) {
                                            Some(value) => {
                                                selected.insert(name.clone(), value.clone());
                                            }
                                            None => missing.push(json!(name)),
                                        }
                                    }
                                    report.insert("selected".into(), Value::Object(selected));
                                    if !missing.is_empty() {
                                        report.insert("missing".into(), Value::Array(missing));
                                    }
                                }
                                _ => {
                                    if let Some(body) = answer.get("body") {
                                        report.insert("body".into(), body.clone());
                                    }
                                }
                            }
                            if succeeded && named.contains(&step.id.as_str()) {
                                kept = Some(answer);
                            }
                        }
                    }
                }
            }
            if !succeeded && !go_on {
                stopped_by = Some(step.id.clone());
            }
        }
        answered.push(Answered {
            id: step.id.clone(),
            succeeded,
            answer: kept,
        });
        reports.push(Value::Object(report));
    }
    let complete = answered.iter().all(|a| a.succeeded);
    tool_result(json!({ "steps": reports, "complete": complete }), !complete)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every pair of routes of the core where an argument of one makes the path of the other:
    /// found here by trying each written-out segment as the argument, and each is refused with
    /// the other route named and nothing to send.
    #[test]
    fn an_argument_that_makes_another_routes_path_is_refused() {
        let routes: Vec<&str> = TOOLS
            .iter()
            .map(|t| t.path)
            .chain(NOT_TOOLS.iter().map(|n| n.path))
            .collect();
        let mut found = Vec::new();
        for tool in TOOLS {
            let own: Vec<&str> = tool.path.split('/').skip(1).collect();
            for other in &routes {
                let theirs: Vec<&str> = other.split('/').skip(1).collect();
                if *other == tool.path || theirs.len() != own.len() {
                    continue;
                }
                // The arguments that would make `other`'s path, when there are any: where the
                // tool has a parameter, what `other` writes there (or any text, when `other`
                // has a parameter there too).
                let mut arguments = Map::new();
                let mut makes = true;
                for (a, b) in own.iter().zip(&theirs) {
                    match (
                        a.strip_prefix(':'),
                        b.starts_with(':') || b.starts_with('*'),
                    ) {
                        (Some(param), false) => {
                            arguments.insert(argument_name(param).into(), json!(b));
                        }
                        (Some(param), true) => {
                            arguments.insert(argument_name(param).into(), json!("x"));
                        }
                        (None, _) => makes &= a == b,
                    }
                }
                if !makes || arguments.values().all(|v| v == "x") {
                    continue;
                }
                if tool.body.is_some() {
                    arguments.insert("body".into(), json!({}));
                }
                let refused = tool.request(&arguments).expect_err(tool.name);
                assert!(
                    refused.contains(&format!("{other} is another route of the API"))
                        && refused.ends_with("nothing was sent"),
                    "{}: {refused}",
                    tool.name
                );
                found.push((tool.name, *other));
            }
        }
        found.sort();
        assert_eq!(
            found,
            [
                ("get_project", "/api/v1/projects/active"),
                ("get_tag", "/api/v1/tags/values"),
                ("remove_module", "/api/v1/modules/install"),
                ("remove_module", "/api/v1/modules/install-url"),
                ("remove_module", "/api/v1/modules/rescan"),
            ]
        );

        let get_project = TOOLS.iter().find(|t| t.name == "get_project").unwrap();
        let ask = |id: &str| {
            let mut arguments = Map::new();
            arguments.insert("project_id".into(), json!(id));
            get_project.request(&arguments).map(|r| r.uri().to_string())
        };
        assert_eq!(
            ask("active").unwrap_err(),
            "'active' is no project_id get_project can ask for: /api/v1/projects/active is \
             another route of the API, and the request would reach it instead (the tool \
             get_active_project is the one for it); nothing was sent"
        );
        // Only the very text is another route: the router compares a path as it is written.
        assert_eq!(ask("Active").unwrap(), "/api/v1/projects/Active");
        assert_eq!(ask("active ").unwrap(), "/api/v1/projects/active%20");
        assert_eq!(ask("plant").unwrap(), "/api/v1/projects/plant");
    }

    #[test]
    fn the_runtimes_body_schema_takes_what_the_route_takes_and_refuses_what_it_refuses() {
        use crate::runtimes::RuntimesConfig;
        use mythos_module::protocol::TaskKind;
        let schema = runtimes_config_body();
        let instance = &schema["properties"]["instances"]["items"]["properties"];
        let kind = &instance["tasks"]["items"]["properties"]["kind"];
        let variants = kind["oneOf"].as_array().expect("one object per kind");
        let mut types: Vec<&str> = Vec::new();
        for v in variants {
            assert_eq!(v["additionalProperties"], json!(false), "{v}");
            let name = v["properties"]["type"]["const"].as_str().unwrap();
            types.push(name);
            let sample = |field: &str| match field {
                "type" => json!(name),
                "tag" => json!("A.B.c"),
                _ => json!(1),
            };
            let required: Vec<&str> = v["required"]
                .as_array()
                .unwrap()
                .iter()
                .map(|r| r.as_str().unwrap())
                .collect();
            let least: serde_json::Map<String, Value> = required
                .iter()
                .map(|f| (f.to_string(), sample(f)))
                .collect();
            let parse = |o: &serde_json::Map<String, Value>| {
                serde_json::from_value::<TaskKind>(Value::Object(o.clone()))
            };
            assert!(parse(&least).is_ok(), "{name}: its required fields");
            // Each field the schema lists, the route takes.
            for field in v["properties"].as_object().unwrap().keys() {
                let mut with = least.clone();
                with.insert(field.clone(), sample(field));
                assert!(parse(&with).is_ok(), "{name}: {field}");
            }
            // A field it does not list, and a required field left out, the route refuses.
            let mut extra = least.clone();
            extra.insert("nope".into(), json!(1));
            assert!(parse(&extra).is_err(), "{name}: an unknown field");
            for field in required.iter().filter(|f| **f != "type") {
                let mut missing = least.clone();
                missing.remove(*field);
                assert!(parse(&missing).is_err(), "{name}: without {field}");
            }
        }
        types.sort_unstable();
        assert_eq!(types, ["cycle", "cyclic", "event", "startup"]);

        // The making of it: listed for program and programs.
        for at in [
            &instance["program"]["properties"]["created"],
            &instance["programs"]["items"]["properties"]["created"],
        ] {
            assert_eq!(at["type"], json!("string"));
            assert!(at["description"]
                .as_str()
                .unwrap()
                .contains("A program deleted and made again under its name has another"));
        }
        // The project program a build is of: listed for program and programs, and taken.
        for at in [
            &instance["program"]["properties"]["built_from"],
            &instance["programs"]["items"]["properties"]["built_from"],
        ] {
            assert_eq!(at["type"], json!("string"));
            assert!(at["description"]
                .as_str()
                .unwrap()
                .contains("The project program this is a build of, as the logic module names it"));
        }
        let built: RuntimesConfig = serde_json::from_value(json!({"instances": [{
            "id": "t", "module": "vm", "run": true,
            "program": {"name": "a", "built_from": "A", "version": "1", "interval_ms": 20, "code": "00"}
        }]}))
        .unwrap();
        assert_eq!(built.validate(), Ok(()));
        assert_eq!(
            built.instances[0]
                .program
                .as_ref()
                .unwrap()
                .built_from
                .as_deref(),
            Some("A")
        );

        // A program's interval_ms: 0 is taken when tasks are given, so the schema allows it.
        let program = &instance["programs"]["items"]["properties"]["interval_ms"];
        assert_eq!(program["minimum"], json!(0));
        let p = |name: &str, interval_ms: u64| json!({"name": name, "version": "1", "interval_ms": interval_ms, "code": "00"});
        let config: RuntimesConfig = serde_json::from_value(json!({"instances": [{
            "id": "t", "module": "vm", "run": true, "programs": [p("a", 0), p("b", 0)],
            "tasks": [{"name": "f", "kind": {"type": "cyclic", "interval_ms": 20},
                       "priority": 1, "programs": ["a", "b"]}]
        }]}))
        .unwrap();
        assert_eq!(config.validate(), Ok(()));
    }

    #[test]
    fn the_mcp_schema_describes_data() {
        use crate::runtimes::RuntimesConfig;
        let schema = runtimes_config_body();
        let instance = &schema["properties"]["instances"]["items"];
        assert!(instance["description"]
            .as_str()
            .unwrap()
            .ends_with("data: the data blocks its programs share."));
        let held = &instance["properties"]["data"]["items"];
        let used = &instance["properties"]["programs"]["items"]["properties"]["data"]["items"];
        assert_eq!(
            used, &instance["properties"]["program"]["properties"]["data"]["items"],
            "the same for program and programs"
        );
        let names = |v: &Value| -> Vec<String> {
            let mut n: Vec<String> = v
                .as_array()
                .unwrap()
                .iter()
                .map(|r| r.as_str().unwrap().to_string())
                .collect();
            n.sort_unstable();
            n
        };
        let keys = |v: &Value| -> Vec<String> {
            let mut n: Vec<String> = v.as_object().unwrap().keys().cloned().collect();
            n.sort_unstable();
            n
        };
        for v in [
            held,
            used,
            &held["properties"]["members"]["items"],
            &used["properties"]["members"]["items"],
        ] {
            assert_eq!(v["additionalProperties"], json!(false), "{v}");
        }
        // Required as the route requires: `constant` and `written` have no default; `retain` has.
        assert_eq!(
            names(&used["required"]),
            ["constant", "layout", "members", "name", "offset", "size", "type"]
        );
        assert_eq!(
            names(&used["properties"]["members"]["items"]["required"]),
            ["name", "offset", "size", "type", "written"]
        );
        assert_eq!(
            names(&held["required"]),
            ["layout", "members", "name", "size", "type"]
        );
        assert_eq!(
            keys(&held["properties"]),
            ["layout", "members", "name", "retain", "size", "type"]
        );
        assert_eq!(
            names(&held["properties"]["members"]["items"]["required"]),
            keys(&held["properties"]["members"]["items"]["properties"])
        );

        // A body written as the schema says validates; one field more, the route refuses.
        let member = json!({"name": "x", "type": "DINT", "offset": 0, "size": 4});
        let mut written = member.clone();
        written["written"] = json!(true);
        let body = json!({"instances": [{
            "id": "t", "module": "vm", "run": true,
            "program": {"name": "a", "version": "1", "interval_ms": 20, "code": "00",
                "data": [{"name": "S", "type": "T", "layout": "0123456789abcdef", "offset": 0,
                          "size": 4, "constant": false, "members": [written]}]},
            "data": [{"name": "S", "type": "T", "layout": "0123456789abcdef", "size": 4,
                      "retain": true, "members": [member]}]
        }]});
        let config: RuntimesConfig = serde_json::from_value(body.clone()).unwrap();
        assert_eq!(config.validate(), Ok(()));
        let mut extra = body;
        extra["instances"][0]["data"][0]["members"][0]["written"] = json!(false);
        assert!(serde_json::from_value::<RuntimesConfig>(extra)
            .unwrap_err()
            .to_string()
            .contains("unknown field `written`"));
    }

    #[test]
    fn the_watch_tool_says_each_list_is_its_own_and_what_bounds_it() {
        let watch = TOOLS
            .iter()
            .find(|t| t.name == "watch_runtime")
            .expect("watch_runtime")
            .description;
        for said in [
            "Each list of variables is a watch of its own",
            "callers with the very same list (the same names in the same order) share one watch and one answer",
            "the union of every list watched of it, each name once, at most 256 names, and keeps at most 256 lists",
            "a new list that would pass either is refused with 409 and words saying why, nothing is watched, and a list already watched is never refused",
            "A list nobody asks for again within 5 s is let go",
        ] {
            assert!(watch.contains(said), "watch_runtime: {said}");
        }
        assert_eq!(
            crate::runtimes::WATCH_LIMIT,
            256,
            "the figure the words give"
        );
        assert_eq!(
            crate::runtimes::WATCH_KEPT.as_secs(),
            5,
            "the time the words give"
        );
    }

    #[test]
    fn the_runtime_tools_say_what_they_take_and_report_of_data_blocks() {
        let tool = |name: &str| {
            TOOLS
                .iter()
                .find(|t| t.name == name)
                .unwrap_or_else(|| panic!("no tool {name}"))
                .description
        };
        let save = tool("save_runtimes_config");
        for said in [
            "its data (each data block its code declares in VAR_EXTERNAL, as the compiler gave it; required when it declares any)",
            "a runtime module that does not say it hands data blocks over is refused a runtime with data",
            "each block in one runtime only",
            "no route of this server returns them",
            "two instances holding programs of one built_from are refused, and nothing is saved",
            "a start gives a program only the values kept for it (by built_from and created when both name one, else by program name; a program made again under its name is another program), and none when values kept for two programs could be it",
            "The one exception is a retain file written before values were kept per program (a JSON array): it is given once, as it is, to whatever the runtime runs at its next warm start, not_given then empty, and written again per program.",
            "never a build of a project made active since the running one was started",
            "so a running instance that names no project program is replaced online by a build of any program of the same PROGRAM name",
            "'changes.runtimes' lists in not_given each kept value it did not give, and why",
            "When the values kept for a runtime were not read (a retain file that cannot be read, is of no form known, or holds the key $serde_json::private::RawValue), its entry in 'changes.runtimes' gives why in retain_unread, naming the file, and no value kept was given to it: started warm its RETAIN variables took their initial values, changed online (start 'online') they kept the values of the build that ran, and a cold load (start 'cold') gives none in any case, which its words say; retain_unread is null otherwise. A retain file that was not read is moved aside, unchanged, in its directory as <id>.json.unread-<UTC time>, before anything is written in its place, and retain_unread ends saying where it now is, or that it was no longer there to move (moved or removed since it was read: the values are then kept in its place); when it cannot be moved it is left as it is, nothing is written over it, and retain_unread says why and that the runtime's RETAIN values are not kept on disk while that build runs.",
        ] {
            assert!(save.contains(said), "save_runtimes_config: {said}");
        }
        // The precondition: what the read gives, what the save takes, and that a save without
        // it is said to be able to overwrite another's.
        for said in [
            "Pass revision, the one get_runtimes_config gave",
            "the save is refused with 409 and words saying so, and nothing is saved or applied",
            "A save without revision can overwrite a save made since the read.",
            "The answer's revision is that of what was saved.",
        ] {
            assert!(save.contains(said), "save_runtimes_config: {said}");
        }
        let read = tool("get_runtimes_config");
        for said in [
            "the lower hex SHA-256 of the stored file's bytes as read (of no bytes when the project has none)",
            "Pass the revision to save_runtimes_config",
            "A save without it can overwrite a save made since the read.",
            "An empty file has no bytes either, so it has the revision of no file: the read refuses it (it is not a configuration), and a save passing the revision of no file replaces it.",
        ] {
            assert!(read.contains(said), "get_runtimes_config: {said}");
        }
        let saving = TOOLS
            .iter()
            .find(|t| t.name == "save_runtimes_config")
            .unwrap();
        assert_eq!(
            saving.query.iter().map(|(k, _)| *k).collect::<Vec<_>>(),
            ["start", "revision", "load"],
            "the save's query keys are those the route takes"
        );
        // What a save does to a runtime nobody changed, and how one is loaded all the same.
        let key = |name: &str| saving.query.iter().find(|(k, _)| *k == name).unwrap().1;
        assert!(key("start").contains(
            "A runtime whose saved configuration is the one it runs is neither started nor replaced, and is kept as it is (changes.kept), unless load names it"
        ));
        assert!(key("load").contains(
            "it is loaded again even when what is saved for it is the configuration it runs"
        ));
        assert!(tool("list_runtimes")
            .contains("lists them in data, each member with its writer: the program that writes it, null when none does"));
        let (used, held) = data_schemas();
        assert!(used["description"]
            .as_str()
            .unwrap()
            .contains("Required for every block the code declares"));
        assert!(held["properties"]["members"]["description"]
            .as_str()
            .unwrap()
            .contains("without their written, which this list does not take"));
        assert!(
            used["properties"]["members"]["items"]["properties"]["written"]["description"]
                .as_str()
                .unwrap()
                .contains("Never change it")
        );
    }

    /// The six commands to a runtime take project_id, as the routes do, and say what a runtime
    /// of another project answers; list_runtimes says each runtime's project.
    #[test]
    fn the_runtime_commands_take_the_project_meant_and_say_what_another_answers() {
        for name in [
            "run_runtime",
            "cold_start_runtime",
            "stop_runtime",
            "watch_runtime",
            "force_runtime_variable",
            "release_runtime_forces",
        ] {
            let tool = TOOLS.iter().find(|t| t.name == name).unwrap();
            assert_eq!(
                tool.query.iter().map(|(k, _)| *k).collect::<Vec<_>>(),
                ["project_id"],
                "{name}"
            );
            assert!(
                tool.description.contains("Pass project_id, the project you mean: a runtime started for another project (list_runtimes: project), or for none known, refuses with 409 and words saying which, and nothing changes; without it the runtime is asked whatever project it runs."),
                "{name}"
            );
            let described = tool.describe();
            let schema = &described["inputSchema"];
            assert_eq!(
                schema["properties"]["project_id"]["type"], "string",
                "{name}"
            );
            assert!(
                schema["properties"]["project_id"]["description"]
                    .as_str()
                    .unwrap()
                    .contains("refused with 409"),
                "{name}"
            );
            assert!(
                !schema["required"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("project_id")),
                "{name}: it is optional"
            );

            let mut arguments = Map::new();
            arguments.insert("runtime_id".into(), json!("tank"));
            if tool.body.is_some() {
                arguments.insert("body".into(), json!({}));
            }
            let path = tool.path.replace(":runtime", "tank");
            assert_eq!(
                tool.request(&arguments).unwrap().uri().to_string(),
                path,
                "{name}: left out, nothing is sent"
            );
            arguments.insert("project_id".into(), json!("plant_a"));
            assert_eq!(
                tool.request(&arguments).unwrap().uri().to_string(),
                format!("{path}?project_id=plant_a"),
                "{name}"
            );
        }
        let list = TOOLS.iter().find(|t| t.name == "list_runtimes").unwrap();
        assert!(list.description.contains(
            "Each runtime says project: the project it was started for, null when none was known"
        ));
    }

    /// What the project and plant tools say of ids and of what they answer.
    #[test]
    fn the_project_tools_say_which_ids_they_refuse_and_what_they_answer() {
        let tool = |name: &str| TOOLS.iter().find(|t| t.name == name).unwrap();
        assert!(tool("create_project").description.contains(
            "A device name of Windows (CON, PRN, AUX, NUL, COM0 to COM9, LPT0 to LPT9, in any letter case) is refused (400) on every operating system, so every project can be copied to every node; a project stored under one before is reached by its exact name only."
        ));
        assert!(create_project_body()["properties"]["id"]["description"]
            .as_str()
            .unwrap()
            .contains("not a device name of Windows"));
        assert!(tool("get_plant").description.contains(
            "A project with no plant of its own is one device, this controller (implicit: true); a project that is not stored is 404, never a plant."
        ));
        assert!(tool("set_plant_device").description.contains(
            "Changes of one plant made at once are made one after the other, each checked against the plant as the one before left it: none is lost."
        ));
        assert!(tool("list_projects").description.contains(
            "Only a real directory is a project: a symbolic link, a junction or a file under the storage root is not listed, never followed, every project route answers 404 with words saying what it is, and no project is made over it (400)."
        ));
        for name in ["save_io_config", "save_runtimes_config"] {
            assert!(
                tool(name).description.contains(
                    "field I/O did not take it: switched off on this node, the tag bus unavailable"
                ),
                "{name}"
            );
            assert!(
                tool(name)
                    .description
                    .contains("applied is never true when nothing was put in force."),
                "{name}"
            );
        }
        for name in ["download_device", "download_plant"] {
            assert!(tool(name).description.contains(
                "when its project file says another id, the answer's id_problem says so (in the words of the node it went to), and nothing is refused, renamed or rewritten."
            ), "{name}");
            assert!(tool(name).description.contains(
                "Done only when what the device's project configures was put in force on that node; when the node installed it and made it active but nothing of it runs (field I/O off on that node, the tag bus unavailable, its I/O configuration refused, or no I/O manager), the state is not_in_force, in_force is false and why_not_in_force says why in that node's words; in_force is null when the node did not say (an earlier version)."
            ), "{name}");
        }
        assert!(tool("download_plant")
            .description
            .contains("not_in_force (installed and active, nothing of it runs, and why)"));
    }

    /// An answer that could not be read whole is an error, never an empty answer; an empty
    /// one is no body, and one that is not JSON is its text.
    #[tokio::test]
    async fn an_answer_cut_off_is_an_error_and_an_empty_one_is_no_body() {
        assert_eq!(answer_body(Body::empty(), 8).await, Ok(None));
        assert_eq!(
            answer_body(Body::from("{\"a\":1}"), 8).await,
            Ok(Some(json!({"a": 1})))
        );
        assert_eq!(
            answer_body(Body::from("plain"), 8).await,
            Ok(Some(json!("plain")))
        );
        let unread = answer_body(Body::from("{\"a\":123}"), 8).await.unwrap_err();
        assert!(
            unread.contains("could not be read") && unread.contains("8 bytes"),
            "{unread}"
        );
    }

    /// What a reference brings into a step's arguments is checked as a body is at the door:
    /// serde_json's own key, in an answer, does not reach a route by way of a reference.
    #[test]
    fn a_reference_that_brings_the_raw_value_key_refuses_its_step() {
        let step = |arguments: Value| Step {
            id: "next".into(),
            name: "create_project".into(),
            tool: Found::Core(TOOLS.iter().find(|t| t.name == "create_project").unwrap()),
            arguments: arguments.as_object().unwrap().clone(),
            select: None,
        };
        let answered = |body: Value| {
            vec![Answered {
                id: "first".into(),
                succeeded: true,
                answer: Some(json!({"status": 200, "body": body})),
            }]
        };
        let taking = step(json!({"body": {"$step": "first", "path": "/body"}}));
        let key = "$serde_json::private::RawValue";
        let refused = arguments_of(&taking, &answered(json!({ key: "1" }))).unwrap_err();
        assert!(refused.contains(key), "{refused}");
        assert_eq!(
            arguments_of(&taking, &answered(json!({"id": "plant"}))).unwrap(),
            json!({"body": {"id": "plant"}})
                .as_object()
                .unwrap()
                .clone()
        );
        // A step that takes nothing from an answer is as its caller wrote it: the door of the
        // request it came in has read it already.
        let plain = step(json!({"body": {"id": "plant"}}));
        assert!(arguments_of(&plain, &[]).is_ok());
    }

    /// A module's tool gives the form its route declares, as the result of a tool is; a form
    /// that is no object is left out, and so is none.
    #[test]
    fn a_modules_tool_gives_the_form_its_route_declares() {
        use mythos_module::protocol::{RouteDecl, RouteScope};
        let tool = |answer: Option<Value>| ModuleTool {
            provides: "hmi".into(),
            version: "1.0.0".into(),
            decl: RouteDecl {
                method: "GET".into(),
                path: "/screens".into(),
                scope: RouteScope::Project,
                role: Some("viewer".into()),
                tool: "list_screens".into(),
                summary: "Screens".into(),
                body: None,
                query: vec![],
                needs: vec![],
                answer,
            },
        };
        let form = json!({ "type": "array", "items": { "type": "string" } });
        assert_eq!(
            tool(Some(form.clone())).describe()["outputSchema"],
            result_form(form.clone())
        );
        assert_eq!(
            result_form(form.clone())["anyOf"][0]["properties"]["body"],
            form
        );
        for no_form in [
            None,
            Some(json!("a list of screens")),
            Some(json!([])),
            Some(Value::Null),
            // What the official client cannot compile, which fails its whole listing: a type
            // that is none, and a reference, which would point into the result's form.
            Some(json!({ "type": "text" })),
            Some(
                json!({ "type": "array", "items": { "$ref": "#/$defs/screen" },
                "$defs": { "screen": { "type": "object" } } }),
            ),
        ] {
            let described = tool(no_form.clone()).describe();
            assert!(described.get("outputSchema").is_none(), "{no_form:?}");
            assert_eq!(described["name"], "list_screens");
        }
    }

    /// A form is given to a client only when it is of the keywords a client compiles, each of
    /// its kind, wherever in the form it is; the refusal names the place.
    #[test]
    fn a_form_a_client_could_not_compile_is_told_by_its_place() {
        let taken = json!({
            "title": "Screens", "description": "Every screen",
            "type": "object",
            "required": ["list"],
            "properties": {
                "list": { "type": "array", "minItems": 0, "maxItems": 9, "items": {
                    "type": ["object", "null"],
                    "properties": {
                        "name": { "type": "string", "minLength": 1, "maxLength": 64 },
                        "kind": { "enum": ["POPUP", "EMBEDDED"] },
                        "version": { "const": 1 },
                        "width": { "type": "integer", "minimum": 0, "maximum": 4096.5 },
                        "value": {}
                    },
                    "additionalProperties": { "type": "string" }
                } },
                "more": { "anyOf": [{ "type": "null" }], "oneOf": [{}], "allOf": [{}] }
            },
            "additionalProperties": false
        });
        assert_eq!(form_problem(&taken, "", 0), None);

        for (form, problem) in [
            (json!("text"), "the form is no object"),
            (json!({ "type": "text" }), "the form: 'type' is neither one of the seven types of JSON Schema nor a list of them"),
            (json!({ "type": [] }), "the form: 'type' is neither one of the seven types of JSON Schema nor a list of them"),
            (json!({ "type": ["string", "string"] }), "the form: 'type' is neither one of the seven types of JSON Schema nor a list of them"),
            (json!({ "type": 1 }), "the form: 'type' is neither one of the seven types of JSON Schema nor a list of them"),
            (json!({ "$ref": "#/$defs/a" }), "the form: '$ref' is no keyword a form may use"),
            (json!({ "$defs": {} }), "the form: '$defs' is no keyword a form may use"),
            (json!({ "$id": "urn:x" }), "the form: '$id' is no keyword a form may use"),
            (json!({ "pattern": "(" }), "the form: 'pattern' is no keyword a form may use"),
            (json!({ "enum": [] }), "the form: 'enum' is no list of at least one value"),
            (json!({ "enum": "a" }), "the form: 'enum' is no list of at least one value"),
            (json!({ "minimum": "0" }), "the form: 'minimum' is no number"),
            (json!({ "maxItems": -1 }), "the form: 'maxItems' is no whole number of 0 or more"),
            (json!({ "minLength": 1.5 }), "the form: 'minLength' is no whole number of 0 or more"),
            (json!({ "required": "id" }), "the form: 'required' is no list of names, each once"),
            (json!({ "required": ["id", "id"] }), "the form: 'required' is no list of names, each once"),
            (json!({ "required": [1] }), "the form: 'required' is no list of names, each once"),
            (json!({ "description": 1 }), "the form: 'description' is no text"),
            (json!({ "properties": [] }), "the form: 'properties' is no object"),
            (json!({ "anyOf": [] }), "the form: 'anyOf' is no list of at least one schema"),
            (json!({ "items": true }), "/[] is no object"),
            (json!({ "items": [{ "type": "string" }] }), "/[] is no object"),
            (json!({ "properties": { "a": { "items": { "type": "text" } } } }), "/a/[]: 'type' is neither one of the seven types of JSON Schema nor a list of them"),
            (json!({ "additionalProperties": { "$ref": "#" } }), "/*: '$ref' is no keyword a form may use"),
            (json!({ "anyOf": [{}, { "properties": { "b": 1 } }] }), "/anyOf[1]/b is no object"),
            (json!({ "allOf": [{ "oneOf": [{ "enum": [] }] }] }), "/allOf[0]/oneOf[0]: 'enum' is no list of at least one value"),
        ] {
            assert_eq!(form_problem(&form, "", 0).as_deref(), Some(problem), "{form}");
        }

        // Nested as deep as is taken, and one deeper.
        let nested =
            |depth: usize| (0..depth).fold(json!({}), |inner, _| json!({ "items": inner }));
        assert_eq!(form_problem(&nested(FORM_DEPTH), "", 0), None);
        assert!(form_problem(&nested(FORM_DEPTH + 1), "", 0)
            .is_some_and(|p| p.ends_with("is nested deeper than 32")));
    }

    /// A form said for a name that is no tool is never listed, and of a name given twice only
    /// the first is.
    #[test]
    fn every_answer_said_is_of_a_tool_and_said_once() {
        for (i, answer) in ANSWERS.iter().enumerate() {
            let name = answer.tool;
            assert!(TOOLS.iter().any(|t| t.name == name), "{name} is no tool");
            assert!(
                ANSWERS[..i].iter().all(|other| other.tool != name),
                "{name} is given twice"
            );
        }
    }

    /// A module may not declare a tool under a name the core calls: its route would never be
    /// reached, and the name would be listed twice.
    #[test]
    fn every_name_the_core_calls_is_one_a_module_may_not_declare() {
        for name in TOOLS
            .iter()
            .map(|t| t.name)
            .chain(STEP_TOOLS.iter().map(|t| t.name))
            .chain(LOOKUP_TOOLS.iter().map(|t| t.name))
        {
            assert!(core_has(name), "{name}");
        }
        for name in [
            "find_tools",
            "describe_tools",
            "read_steps",
            "run_steps",
            "list_tags",
        ] {
            assert!(core_has(name), "{name}");
        }
        for name in ["create_screen", "find_tool", ""] {
            assert!(!core_has(name), "{name}");
        }
    }

    #[test]
    fn tool_names_are_unique_and_every_route_appears_once() {
        let mut names: Vec<&str> = TOOLS
            .iter()
            .map(|t| t.name)
            .chain(STEP_TOOLS.iter().map(|t| t.name))
            .chain(LOOKUP_TOOLS.iter().map(|t| t.name))
            .collect();
        names.sort();
        let before = names.len();
        names.dedup();
        assert_eq!(names.len(), before, "two tools share a name");

        let mut routes: Vec<(&str, &str)> = TOOLS
            .iter()
            .map(|t| (t.method, t.path))
            .chain(NOT_TOOLS.iter().map(|n| (n.method, n.path)))
            .collect();
        routes.sort();
        let before = routes.len();
        routes.dedup();
        assert_eq!(routes.len(), before, "a route is listed twice");
    }

    #[test]
    fn a_path_parameter_is_encoded_so_a_tag_uri_stays_one_segment() {
        let tool = TOOLS.iter().find(|t| t.name == "get_tag").unwrap();
        let mut arguments = Map::new();
        arguments.insert("uri".into(), json!("A.B.c/../x y"));
        let request = tool.request(&arguments).unwrap();
        assert_eq!(request.uri().to_string(), "/api/v1/tags/A.B.c%2F..%2Fx%20y");
    }

    #[test]
    fn missing_and_unknown_arguments_are_refused() {
        let tool = TOOLS.iter().find(|t| t.name == "get_project").unwrap();
        assert!(tool
            .request(&Map::new())
            .unwrap_err()
            .contains("project_id"));
        let mut arguments = Map::new();
        arguments.insert("project_id".into(), json!("p"));
        arguments.insert("nonsense".into(), json!(1));
        assert!(tool.request(&arguments).unwrap_err().contains("nonsense"));
    }

    #[test]
    fn origins_other_than_this_host_are_refused() {
        let with = |origin: Option<&str>, host: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(header::HOST, host.parse().unwrap());
            if let Some(origin) = origin {
                headers.insert(header::ORIGIN, origin.parse().unwrap());
            }
            origin_allowed(&headers)
        };
        assert!(with(None, "10.0.0.5:8080"));
        assert!(with(Some("http://localhost:5173"), "127.0.0.1:8080"));
        assert!(with(Some("http://127.0.0.1:3000"), "127.0.0.1:8080"));
        assert!(with(Some("http://[::1]:3000"), "[::1]:8080"));
        assert!(with(Some("http://10.0.0.5:8080"), "10.0.0.5:8080"));
        assert!(!with(Some("http://evil.example"), "127.0.0.1:8080"));
        assert!(!with(Some("http://10.0.0.5.evil.example"), "10.0.0.5:8080"));
    }
}
