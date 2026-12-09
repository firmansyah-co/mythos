//! The check a test holds a tool's answer against the form its `outputSchema` says with.
//! Shared by the tests of the core's tools and of the tools that need a module running
//! (`mythos-module-tests`), which take this file by its path.

use serde_json::Value;
use std::collections::BTreeSet;

fn is_kind(kind: &str, value: &Value) -> bool {
    match kind {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "null" => value.is_null(),
        "integer" => value.is_i64() || value.is_u64(),
        "number" => value.is_number(),
        other => panic!("'{other}' is no kind this check knows"),
    }
}

/// Why `value` is not of the form `schema` says. The keywords read are the ones the tools'
/// forms use; any other fails the check, so none is passed over unread. With `whole`, an
/// object whose members the form names may hold no member it does not name: a client is not
/// asked that much, this test is, so that a member a route gains is noticed here.
///
/// `seen` is given each place of the form a value was held against, a named member that is
/// not there among them (`said` lists them all).
pub fn fits(
    schema: &Value,
    value: &Value,
    whole: bool,
    at: &str,
    seen: &mut BTreeSet<String>,
) -> Result<(), String> {
    let rules = schema
        .as_object()
        .ok_or_else(|| format!("{at}: the form is no object"))?;
    let mut kinded = false;
    for (keyword, rule) in rules {
        match keyword.as_str() {
            "description" => {}
            "type" => {
                let kinds: Vec<&str> = match rule {
                    Value::String(kind) => vec![kind.as_str()],
                    Value::Array(kinds) => kinds.iter().map(|k| k.as_str().unwrap()).collect(),
                    other => return Err(format!("{at}: a type of {other}")),
                };
                let kind = kinds
                    .iter()
                    .find(|kind| is_kind(kind, value))
                    .ok_or_else(|| format!("{at}: {value} is none of {kinds:?}"))?;
                seen.insert(format!("{at}:{kind}"));
                kinded = true;
            }
            "enum" => {
                if !rule.as_array().unwrap().contains(value) {
                    return Err(format!("{at}: {value} is none of {rule}"));
                }
                seen.insert(format!("{at}={value}"));
                kinded = true;
            }
            "minimum" | "maximum" => {
                if let Some(number) = value.as_f64() {
                    let bound = rule.as_f64().unwrap();
                    let within = if keyword == "minimum" {
                        number >= bound
                    } else {
                        number <= bound
                    };
                    if !within {
                        return Err(format!("{at}: {value} is past the {keyword} {rule}"));
                    }
                }
            }
            "required" => {
                if let Some(object) = value.as_object() {
                    for name in rule.as_array().unwrap() {
                        if !object.contains_key(name.as_str().unwrap()) {
                            return Err(format!("{at}: there is no {name}"));
                        }
                    }
                }
            }
            "properties" => {
                if let Some(object) = value.as_object() {
                    let named = rule.as_object().unwrap();
                    for (name, member) in object {
                        match named.get(name) {
                            Some(form) => fits(form, member, whole, &format!("{at}/{name}"), seen)?,
                            None if whole => {
                                return Err(format!("{at}: the member '{name}' is not named"))
                            }
                            None => {}
                        }
                    }
                    for name in named.keys().filter(|name| !object.contains_key(*name)) {
                        seen.insert(format!("{at}/{name}:absent"));
                    }
                }
            }
            "items" => {
                if let Some(items) = value.as_array() {
                    for item in items {
                        fits(rule, item, whole, &format!("{at}/[]"), seen)?;
                    }
                }
            }
            "anyOf" => {
                let mut why = Vec::new();
                let any = rule.as_array().unwrap().iter().any(|form| {
                    fits(form, value, whole, at, seen)
                        .map_err(|e| why.push(e))
                        .is_ok()
                });
                if !any {
                    return Err(format!("{at}: none of its forms: {}", why.join("; ")));
                }
            }
            other => return Err(format!("{at}: the keyword '{other}' is not read")),
        }
    }
    if !kinded {
        seen.insert(format!("{at}:any"));
    }
    Ok(())
}

/// Every place of a form that `fits` can hold a value against, named as `fits` names it.
pub fn said(schema: &Value, at: &str, places: &mut BTreeSet<String>) {
    if let Some(values) = schema.get("enum") {
        for value in values.as_array().unwrap() {
            places.insert(format!("{at}={value}"));
        }
    } else {
        match schema.get("type") {
            Some(Value::String(kind)) => {
                places.insert(format!("{at}:{kind}"));
            }
            Some(Value::Array(kinds)) => {
                for kind in kinds {
                    places.insert(format!("{at}:{}", kind.as_str().unwrap()));
                }
            }
            _ => {
                places.insert(format!("{at}:any"));
            }
        }
    }
    if let Some(members) = schema.get("properties").and_then(Value::as_object) {
        let always: Vec<&str> = schema
            .get("required")
            .and_then(Value::as_array)
            .map(|names| names.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        for (name, form) in members {
            said(form, &format!("{at}/{name}"), places);
            // A member not said to be always there: an answer without it is a place too.
            if !always.contains(&name.as_str()) {
                places.insert(format!("{at}/{name}:absent"));
            }
        }
    }
    if let Some(items) = schema.get("items") {
        said(items, &format!("{at}/[]"), places);
    }
}

/// The form a tool of `tools` (the `tools` of a `tools/list`) says the body of its answer
/// has: what its route answers with a 2xx.
#[allow(dead_code)]
pub fn answer_form(tools: &[Value], name: &str) -> Value {
    let form = tools
        .iter()
        .find(|tool| tool["name"] == name)
        .unwrap_or_else(|| panic!("{name} is not listed"))["outputSchema"]["anyOf"][0]
        ["properties"]["body"]
        .clone();
    assert!(form.is_object(), "{name} says no form of its answer");
    form
}

/// The places of `form` that `seen` does not hold: what no answer was held against.
#[allow(dead_code)]
pub fn unseen(form: &Value, at: &str, seen: &BTreeSet<String>) -> Vec<String> {
    let mut places = BTreeSet::new();
    said(form, at, &mut places);
    places.difference(seen).cloned().collect()
}
