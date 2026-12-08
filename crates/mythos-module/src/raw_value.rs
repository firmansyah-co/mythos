//! The key serde_json keeps for itself, [`RAW_VALUE_KEY`], found in JSON text before a reader
//! parses it.
//!
//! axum and tauri turn on serde_json's feature `raw_value`, and cargo gives every crate of one
//! build the same serde_json: the server's build, and a release build of every module, has it.
//! With it, a `serde_json::Value` reads an object whose one key is
//! `$serde_json::private::RawValue` as the JSON value its string holds: `{"text":
//! {"$serde_json::private::RawValue": "\"x\""}}` says an object as text and is read as the
//! string `x`. A reader of a `Value` (or of a type with a `Value` field) would be given something
//! other than what the text says. No JSON of MythOS has that key, so JSON that holds it is
//! refused, naming it.
//!
//! The text is scanned, not parsed. A reader skips what it does not know without checking it
//! (serde_json's `ignore_value` has no depth limit and checks no number's range, no UTF-8 and no
//! surrogate), so a check that parses the text and lets through what it cannot parse is stricter
//! than the reader and is passed by putting a `1e400` before the key. The [`Scanner`] checks
//! nothing a reader could skip: it follows only where strings begin and end, undoes JSON's
//! escapes in each as far as it can still be the key, and finds the key where such a string is
//! followed by `:`. It can find the key in a text no reader takes; it cannot miss one a reader
//! takes as a key. Its text inside a string value is not a key. A text whose first byte that is
//! not JSON whitespace is not `{` or `[` holds no object (a zip, a form, a bare string or number)
//! and is not looked at.
//!
//! Where it is used. The core's door scans every request body with it, chunk by chunk
//! (`mythos_core::api::raw_value`), so a body forwarded to a module has passed it. JSON that
//! reaches a reader without being a request body is checked where it is read, with
//! [`refuse_in_file`]: the core's project files, retain files, module packages and device
//! manifests, and each project file a service module reads from disk (the logic module's
//! `programs.json`, `tasks.json` and `packages.json`, the data blocks file, the HMI's screens
//! and faceplates). What a module process prints is scanned where the host reads it
//! (`crate::host`, `crate::service`): its `--manifest` output, and each line it writes while it
//! serves.

/// The key serde_json keeps for itself (its `raw_value` feature).
pub const RAW_VALUE_KEY: &str = "$serde_json::private::RawValue";

const KEY: &[u8] = RAW_VALUE_KEY.as_bytes();

/// What a body that holds [`RAW_VALUE_KEY`] is answered.
pub fn refusal_words() -> String {
    format!(
        "the key '{RAW_VALUE_KEY}' is not taken: a JSON reader may read its object as another value"
    )
}

/// Whether `bytes`, as one body, holds [`RAW_VALUE_KEY`] as an object's key, as the
/// [`Scanner`] finds it.
pub fn holds_raw_value_key(bytes: &[u8]) -> bool {
    Scanner::new().feed(bytes)
}

/// The check of JSON that reaches a reader without being a request body: a project's file on
/// disk or in a slice, a module package's `module.json`. `Err` with words naming `file` and the
/// key when `text`, the file's whole content, holds [`RAW_VALUE_KEY`] as an object's key (the
/// [`Scanner`] fed it whole): such a file is refused where it is read, before it is parsed,
/// since what a reader of a `serde_json::Value` would make of it is not the file's text.
pub fn refuse_in_file(file: &str, text: &[u8]) -> Result<(), String> {
    if holds_raw_value_key(text) {
        return Err(format!(
            "{file} holds the key '{RAW_VALUE_KEY}', which is not taken: a JSON reader may read \
             its object as another value, so what would be read is not the file's text"
        ));
    }
    Ok(())
}

/// Finds [`RAW_VALUE_KEY`] as an object's key in a body given to it chunk by chunk, however the
/// chunks fall. It validates nothing else.
#[derive(Clone, Debug, Default)]
pub struct Scanner {
    phase: Phase,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Phase {
    /// Nothing but JSON whitespace yet.
    #[default]
    Start,
    /// The body begins otherwise than `{` or `[`: it holds no object and is not looked at.
    Passed,
    /// Outside a string; `after_key` when the last string equalled the key and only whitespace
    /// has followed it.
    Outside { after_key: bool },
    /// Inside a string: how many bytes of the key its text equals so far, `None` once it cannot
    /// be the key; and the escape being read.
    Inside {
        matched: Option<usize>,
        escape: Escape,
    },
    /// The key, followed by `:`.
    Found,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Escape {
    None,
    /// After a `\`.
    Backslash,
    /// After `\u` and `digits` of its four hex digits, whose value so far is `code`.
    Unicode {
        digits: u8,
        code: u32,
    },
}

fn is_whitespace(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r')
}

/// The key matched one byte further, if `c` is its next byte.
fn advance(matched: Option<usize>, c: u8) -> Option<usize> {
    match matched {
        Some(n) if n < KEY.len() && KEY[n] == c => Some(n + 1),
        _ => None,
    }
}

/// One byte inside a string.
fn in_string(matched: Option<usize>, escape: Escape, b: u8) -> Phase {
    match escape {
        Escape::None => match b {
            b'"' => Phase::Outside {
                after_key: matched == Some(KEY.len()),
            },
            b'\\' => Phase::Inside {
                matched,
                escape: Escape::Backslash,
            },
            _ => Phase::Inside {
                matched: advance(matched, b),
                escape: Escape::None,
            },
        },
        Escape::Backslash => match b {
            b'u' => Phase::Inside {
                matched,
                escape: Escape::Unicode { digits: 0, code: 0 },
            },
            b'"' | b'\\' | b'/' => Phase::Inside {
                matched: advance(matched, b),
                escape: Escape::None,
            },
            // `\b \f \n \r \t` stand for control characters, which the key has none of; any
            // other byte is a malformed escape. Either way the string is not the key.
            _ => Phase::Inside {
                matched: None,
                escape: Escape::None,
            },
        },
        Escape::Unicode { digits, code } => match (b as char).to_digit(16) {
            Some(digit) => {
                let code = code * 16 + digit;
                if digits == 3 {
                    Phase::Inside {
                        // The key is ASCII: a code from 0x80 up is never one of its bytes.
                        matched: if code < 0x80 {
                            advance(matched, code as u8)
                        } else {
                            None
                        },
                        escape: Escape::None,
                    }
                } else {
                    Phase::Inside {
                        matched,
                        escape: Escape::Unicode {
                            digits: digits + 1,
                            code,
                        },
                    }
                }
            }
            // A malformed `\u`: not the key, and the byte is read as the string's next one (it
            // may be the closing quote).
            None => in_string(None, Escape::None, b),
        },
    }
}

impl Scanner {
    pub fn new() -> Self {
        Self::default()
    }

    /// Scans the body's next chunk; whether the key has been found in what was given so far.
    pub fn feed(&mut self, chunk: &[u8]) -> bool {
        for &b in chunk {
            self.phase = match self.phase {
                Phase::Passed | Phase::Found => break,
                Phase::Start if is_whitespace(b) => Phase::Start,
                Phase::Start if b == b'{' || b == b'[' => Phase::Outside { after_key: false },
                Phase::Start => Phase::Passed,
                Phase::Outside { .. } if b == b'"' => Phase::Inside {
                    matched: Some(0),
                    escape: Escape::None,
                },
                Phase::Outside { after_key: true } if b == b':' => Phase::Found,
                Phase::Outside { after_key } if is_whitespace(b) => Phase::Outside { after_key },
                Phase::Outside { .. } => Phase::Outside { after_key: false },
                Phase::Inside { matched, escape } => in_string(matched, escape, b),
            };
        }
        self.found()
    }

    /// Whether the key has been found.
    pub fn found(&self) -> bool {
        self.phase == Phase::Found
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// What the feature does: the reason for the scanner. axum turns it on in every build of the
    /// server and of a release module; this crate's tests ask for it (its dev-dependencies).
    #[test]
    fn a_value_reads_the_key_s_object_as_the_value_its_string_holds() {
        let read: serde_json::Value =
            serde_json::from_str(r#"{"text": {"$serde_json::private::RawValue": "\"x\""}}"#)
                .unwrap();
        assert_eq!(read["text"], json!("x"), "{read}");
    }

    /// What a route's reader skips without checking it, before the key.
    fn pads() -> Vec<(&'static str, Vec<u8>)> {
        let deep = format!("{}{}", "[".repeat(200), "]".repeat(200));
        vec![
            ("a number out of range", b"1e400".to_vec()),
            ("an array 200 deep", deep.into_bytes()),
            ("a string of invalid UTF-8", b"\"\xff\xfe\xc3\"".to_vec()),
            ("a string of a lone surrogate", br#""\ud800""#.to_vec()),
        ]
    }

    fn padded(pad: &[u8], tail: &[u8]) -> Vec<u8> {
        let mut body = br#"{"pad": "#.to_vec();
        body.extend_from_slice(pad);
        body.extend_from_slice(br#", "value": "#);
        body.extend_from_slice(tail);
        body.push(b'}');
        body
    }

    const KEYED: &[u8] = br#"{"$serde_json::private::RawValue": "true"}"#;

    #[test]
    fn the_key_is_found_after_whatever_a_route_s_reader_skips_unchecked() {
        for (what, pad) in pads() {
            assert!(holds_raw_value_key(&padded(&pad, KEYED)), "{what}");
            assert!(!holds_raw_value_key(&padded(&pad, b"true")), "{what}");
        }
        // The pad is what a strict parse stops at: serde_json refuses each of these bodies whole,
        // and a typed reader skipping the pad does not (the route reads `value` as `true`).
        #[derive(serde::Deserialize)]
        struct Typed {
            value: serde_json::Value,
        }
        for (what, pad) in pads() {
            let body = padded(&pad, KEYED);
            assert!(
                serde_json::from_slice::<serde_json::Value>(&body).is_err(),
                "{what}"
            );
            let typed: Typed = serde_json::from_slice(&body).unwrap();
            assert_eq!(typed.value, json!(true), "{what}");
        }
    }

    #[test]
    fn the_key_is_found_at_the_top_nested_in_an_array_and_after_three_mib_of_whitespace() {
        for holds in [
            r#"{"$serde_json::private::RawValue": "1"}"#,
            r#"{"a": {"b": {"$serde_json::private::RawValue": "\"x\""}}}"#,
            r#"[1, {"$serde_json::private::RawValue": "2"}]"#,
            r#"{"a": 1, "$serde_json::private::RawValue": "2"}"#,
            r#"{"$serde_json::private::RawValue": {"a": 1}}"#,
            "{\"$serde_json::private::RawValue\" \t\r\n : \"1\"}",
        ] {
            assert!(holds_raw_value_key(holds.as_bytes()), "{holds}");
        }
        let space = " \t\r\n".repeat(3 * 1024 * 1024 / 4);
        let mut body = space.clone().into_bytes();
        body.extend_from_slice(br#"{"a": 1,"#);
        body.extend_from_slice(space.as_bytes());
        body.extend_from_slice(br#""$serde_json::private::RawValue""#);
        body.extend_from_slice(space.as_bytes());
        body.extend_from_slice(br#": "1"}"#);
        assert!(holds_raw_value_key(&body));
    }

    /// Spellings of the key with JSON's escapes, written escaped in the bytes: each one a reader
    /// takes as the key.
    const ESCAPED: [&str; 4] = [
        r#"{"a": {"\u0024serde_json::private::RawValue": "1"}}"#,
        r#"{"a": {"$serde_json::private::\u0052awValue": "1"}}"#,
        r#"{"a": {"$serde\u005fjson\u003A\u003aprivate::RawValu\u0065": "1"}}"#,
        r#"{"a": {"\u0024\u0073\u0065\u0072\u0064\u0065_json::private::RawValue": "1"}}"#,
    ];

    #[test]
    fn the_key_is_found_written_with_escapes() {
        for body in ESCAPED {
            assert!(
                body.as_bytes().contains(&b'\\'),
                "escaped in the bytes: {body}"
            );
            assert!(!body.contains(RAW_VALUE_KEY), "not the plain key: {body}");
            let read: serde_json::Value = serde_json::from_str(body).unwrap();
            assert_eq!(read["a"], json!(1), "a reader takes it as the key: {body}");
            assert!(holds_raw_value_key(body.as_bytes()), "{body}");
        }
        for body in [
            // `\/` is a `/`, which the key has none of.
            r#"{"$serde_json::private::Raw\/Value": "1"}"#,
            // A code of 0x80 or more is never a byte of the key.
            r#"{"\u0124serde_json::private::RawValue": "1"}"#,
            // A malformed escape: no reader takes the string as the key.
            r#"{"\x24serde_json::private::RawValue": "1"}"#,
            r#"{"$serde_json::private::RawValue\n": "1"}"#,
        ] {
            assert!(!holds_raw_value_key(body.as_bytes()), "{body}");
        }
    }

    #[test]
    fn the_key_is_found_however_the_chunks_fall() {
        let mut bodies: Vec<Vec<u8>> = ESCAPED.iter().map(|b| b.as_bytes().to_vec()).collect();
        bodies.push(br#"{"a": "x\\", "$serde_json::private::RawValue" : "1"}"#.to_vec());
        bodies.push(padded(b"1e400", KEYED));
        bodies.push(b"  \n[\"\\u0024serde_json::private::RawValue\"]".to_vec());
        for body in &bodies {
            let whole = holds_raw_value_key(body);
            for at in 0..=body.len() {
                let mut scanner = Scanner::new();
                let first = scanner.feed(&body[..at]);
                let second = scanner.feed(&body[at..]);
                assert_eq!(
                    first || second,
                    whole,
                    "split at {at}: {}",
                    String::from_utf8_lossy(body)
                );
            }
            let mut scanner = Scanner::new();
            let one_by_one = body.iter().any(|b| scanner.feed(&[*b]));
            assert_eq!(one_by_one, whole, "{}", String::from_utf8_lossy(body));
        }
        // The last body holds the key only as an array's string value.
        assert!(!holds_raw_value_key(bodies.last().unwrap()));
        assert!(bodies[..bodies.len() - 1]
            .iter()
            .all(|b| holds_raw_value_key(b)));
    }

    #[test]
    fn the_key_s_text_as_a_value_or_inside_a_string_is_not_the_key() {
        for holds_not in [
            r#"{"text": "$serde_json::private::RawValue"}"#,
            r#"{"text": "$serde_json::private::RawValue", "b": 1}"#,
            r#"["$serde_json::private::RawValue", 1]"#,
            r#"{"$serde_json::private::RawValue ": "1"}"#,
            r#"{"$serde_json::private::RawValu": "1"}"#,
            r#"{"$serde_json::private::RawValueX": "1"}"#,
            // The key's text inside a string, between escaped quotes.
            r#"{"a": "x\", \"$serde_json::private::RawValue\": 1"}"#,
            r#"{"a": "x\\\", \"$serde_json::private::RawValue\": 1"}"#,
            r#"{"a": 1}"#,
            "",
            // Not an object or an array: not looked at.
            r#""$serde_json::private::RawValue": 1, {"$serde_json::private::RawValue": 1}"#,
            "PK\u{3}\u{4} {\"$serde_json::private::RawValue\": \"1\"}",
            "\u{feff}{\"$serde_json::private::RawValue\": \"1\"}",
        ] {
            assert!(!holds_raw_value_key(holds_not.as_bytes()), "{holds_not}");
        }
        for holds in [
            // A string that ends in an escaped quote, then the key.
            r#"{"say \"": "\"", "$serde_json::private::RawValue": "1"}"#,
            // An escaped backslash just before a string's closing quote, then the key.
            r#"{"a": "x\\", "$serde_json::private::RawValue": "1"}"#,
            r#"{"a\\": "\\\\", "$serde_json::private::RawValue": "1"}"#,
        ] {
            let read: serde_json::Value = serde_json::from_str(holds).unwrap();
            // The string before ends where a reader ends it: the key that follows is a key to
            // it too (not first in its object, so kept as an ordinary key).
            assert!(read.get(RAW_VALUE_KEY).is_some(), "{read}");
            assert!(holds_raw_value_key(holds.as_bytes()), "{holds}");
        }
    }

    #[test]
    fn a_file_with_the_key_is_refused_naming_it_and_an_ordinary_file_is_not() {
        let why = "which is not taken: a JSON reader may read its object as another value, so \
                   what would be read is not the file's text";
        for (file, text) in [
            (
                "io.json",
                r#"{"connections": [{"config": {"$serde_json::private::RawValue": "{}"}}]}"#,
            ),
            (
                "runtimes.json",
                r#"{"instances": [{"safe": {"\u0024serde_json::private::RawValue": "1"}}]}"#,
            ),
        ] {
            assert_eq!(
                refuse_in_file(file, text.as_bytes()),
                Err(format!("{file} holds the key '{RAW_VALUE_KEY}', {why}")),
            );
        }
        for ordinary in [
            r#"{"connections": [{"config": {"host": "10.0.0.1"}}]}"#,
            r#"{"note": "$serde_json::private::RawValue"}"#,
            "",
            "(* a program *)",
        ] {
            assert_eq!(
                refuse_in_file("f.json", ordinary.as_bytes()),
                Ok(()),
                "{ordinary}"
            );
        }
    }
}
