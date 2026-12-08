//! The door every request body passes: a JSON body that holds the key serde_json keeps for
//! itself, [`RAW_VALUE_KEY`], is refused before any route reads it.
//!
//! axum and tauri turn on serde_json's feature `raw_value`, and cargo gives every crate of one
//! build the same serde_json. With it, a `serde_json::Value` reads an object whose one key is
//! `$serde_json::private::RawValue` as the JSON value its string holds: `{"text":
//! {"$serde_json::private::RawValue": "\"x\""}}` says an object as text and is read as the
//! string `x`. Every route of this server that reads a `Value` (a module's forwarded route among
//! them) would be given something other than what was sent. No body of this server's API has
//! that key, so a body that holds it is refused, naming it.
//!
//! The body is parsed, not searched: the key can be written with JSON's escapes
//! (`"$serde_json::private::RawValue"`), and its text inside a string value is not a key.
//! A body that is not a JSON document is let through as it is: no route reads it as JSON, and
//! a module package (a zip) is not looked at.
//!
//! What it costs. A body is read here, as every route that takes one reads it: up to
//! [`AT_THE_DOOR`] bytes at once, then parsed once with nothing kept but the depth serde_json
//! tracks (no `Value` is built, no key copied), and handed on as the same bytes. No route of
//! this server streams its request body; each one buffers it, under its own limit. A body
//! longer than [`AT_THE_DOOR`] (only a route with a larger limit takes one: a device's files,
//! a call-home answer, a module package) is handed on as it arrives, under that route's limit,
//! and a copy of it is kept when it begins as a JSON object or array: it is parsed when it has
//! all arrived, and the route's reading of it then ends in an error instead of its end, so the
//! route's handler is never called with it. Such a body is held twice while it is read.

use axum::body::{Body, Bytes};
use axum::extract::Request;
use axum::http::StatusCode;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::{BoxError, Json};
use serde::de::{self, DeserializeSeed, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::json;
use std::collections::VecDeque;
use std::fmt;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};
use tokio_stream::{Stream, StreamExt};

/// The key serde_json keeps for itself (its `raw_value` feature).
pub const RAW_VALUE_KEY: &str = "$serde_json::private::RawValue";

/// What a body that holds [`RAW_VALUE_KEY`] is answered.
pub fn refusal_words() -> String {
    format!(
        "the key '{RAW_VALUE_KEY}' is not taken: a JSON reader may read its object as another value"
    )
}

/// How much of a body is read before any route is given it: axum's own default body limit,
/// so every route without a larger limit of its own is checked here, whole.
pub const AT_THE_DOOR: usize = 2 * 1024 * 1024;

/// Whether `bytes` is a JSON document with [`RAW_VALUE_KEY`] as the key of an object anywhere
/// in it. Bytes that are not one JSON document are not (no route reads them as JSON).
pub fn holds_raw_value_key(bytes: &[u8]) -> bool {
    let mut de = serde_json::Deserializer::from_slice(bytes);
    match Walk.deserialize(&mut de) {
        Ok(()) => false,
        Err(e) => e.to_string().starts_with(FOUND),
    }
}

/// The layer: refuses a body that holds [`RAW_VALUE_KEY`] with 400 and words naming it.
pub async fn refuse(request: Request, next: Next) -> Response {
    let (parts, body) = request.into_parts();
    let mut stream = body.into_data_stream();
    let mut read: Vec<Bytes> = Vec::new();
    let mut length = 0usize;
    let mut ended = true;
    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(chunk) => {
                length += chunk.len();
                read.push(chunk);
                if length > AT_THE_DOOR {
                    ended = false;
                    break;
                }
            }
            Err(e) => {
                return refused(format!("the request body could not be read: {e}"));
            }
        }
    }
    if ended {
        let whole = match read.len() {
            0 => Bytes::new(),
            1 => read.remove(0),
            _ => Bytes::from(read.concat()),
        };
        if holds_raw_value_key(&whole) {
            return refused(refusal_words());
        }
        return next
            .run(Request::from_parts(parts, Body::from(whole)))
            .await;
    }
    // Longer than the door reads: handed on as it arrives, checked when it has all arrived.
    let found = Arc::new(AtomicBool::new(false));
    let checked = Checked {
        read: read.into(),
        rest: Box::pin(stream),
        kept: Kept::Undecided,
        found: Arc::clone(&found),
        done: false,
    };
    let response = next
        .run(Request::from_parts(parts, Body::from_stream(checked)))
        .await;
    if found.load(Ordering::SeqCst) {
        return refused(refusal_words());
    }
    response
}

fn refused(message: String) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({ "error": message }))).into_response()
}

/// What is kept of a long body while it is handed on.
enum Kept {
    /// Only JSON whitespace so far.
    Undecided,
    /// It begins as a JSON object or array: every byte, to be parsed at its end.
    Json(Vec<u8>),
    /// It begins otherwise: it holds no object, nothing is kept.
    Not,
}

/// A long body, handed on chunk by chunk; its end is given as an error instead when the whole
/// holds [`RAW_VALUE_KEY`], so whoever reads it to its end never has it whole.
struct Checked {
    read: VecDeque<Bytes>,
    rest: Pin<Box<dyn Stream<Item = Result<Bytes, axum::Error>> + Send>>,
    kept: Kept,
    found: Arc<AtomicBool>,
    done: bool,
}

impl Checked {
    fn keep(&mut self, chunk: &[u8]) {
        if let Kept::Undecided = self.kept {
            match chunk
                .iter()
                .find(|b| !matches!(b, b' ' | b'\t' | b'\n' | b'\r'))
            {
                Some(b'{' | b'[') => self.kept = Kept::Json(Vec::new()),
                Some(_) => self.kept = Kept::Not,
                None => {}
            }
        }
        if let Kept::Json(kept) = &mut self.kept {
            kept.extend_from_slice(chunk);
        }
    }
}

impl Stream for Checked {
    type Item = Result<Bytes, BoxError>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        if self.done {
            return Poll::Ready(None);
        }
        let next = match self.read.pop_front() {
            Some(chunk) => Some(Ok(chunk)),
            None => match self.rest.as_mut().poll_next(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(next) => next,
            },
        };
        match next {
            Some(Ok(chunk)) => {
                self.keep(&chunk);
                Poll::Ready(Some(Ok(chunk)))
            }
            Some(Err(e)) => {
                self.done = true;
                Poll::Ready(Some(Err(e.into())))
            }
            None => {
                self.done = true;
                if let Kept::Json(kept) = &self.kept {
                    if holds_raw_value_key(kept) {
                        self.found.store(true, Ordering::SeqCst);
                        return Poll::Ready(Some(Err(refusal_words().into())));
                    }
                }
                Poll::Ready(None)
            }
        }
    }
}

/// The start of the error a walk stops with when it meets [`RAW_VALUE_KEY`].
const FOUND: &str = "found the key serde_json keeps for itself";

/// A JSON value walked only to meet [`RAW_VALUE_KEY`] as a key: nothing is built or kept.
struct Walk;

impl<'de> DeserializeSeed<'de> for Walk {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        deserializer.deserialize_any(Walk)
    }
}

impl<'de> Visitor<'de> for Walk {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a JSON value")
    }

    fn visit_bool<E: de::Error>(self, _: bool) -> Result<(), E> {
        Ok(())
    }

    fn visit_i64<E: de::Error>(self, _: i64) -> Result<(), E> {
        Ok(())
    }

    fn visit_u64<E: de::Error>(self, _: u64) -> Result<(), E> {
        Ok(())
    }

    fn visit_f64<E: de::Error>(self, _: f64) -> Result<(), E> {
        Ok(())
    }

    fn visit_str<E: de::Error>(self, _: &str) -> Result<(), E> {
        Ok(())
    }

    fn visit_unit<E: de::Error>(self) -> Result<(), E> {
        Ok(())
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        while seq.next_element_seed(Walk)?.is_some() {}
        Ok(())
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        while map.next_key_seed(Key)?.is_some() {
            map.next_value_seed(Walk)?;
        }
        Ok(())
    }
}

/// An object's key, compared with [`RAW_VALUE_KEY`] as serde_json decoded it (its escapes
/// undone), without copying it.
struct Key;

impl<'de> DeserializeSeed<'de> for Key {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        deserializer.deserialize_str(Key)
    }
}

impl<'de> Visitor<'de> for Key {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("an object's key")
    }

    fn visit_str<E: de::Error>(self, key: &str) -> Result<(), E> {
        if key == RAW_VALUE_KEY {
            return Err(E::custom(FOUND));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::{get, post};
    use axum::Router;
    use tower::ServiceExt;

    /// A route that answers what it was given, and one with a larger limit, behind the layer.
    fn app() -> Router {
        let echo = |body: Bytes| async move { body };
        Router::new()
            .route("/echo", post(echo))
            .route(
                "/large",
                post(echo).layer(axum::extract::DefaultBodyLimit::max(16 * 1024 * 1024)),
            )
            .route("/nothing", get(|| async { "nothing read" }))
            .layer(axum::middleware::from_fn(refuse))
    }

    async fn post_to(path: &str, body: Vec<u8>) -> (StatusCode, Vec<u8>) {
        let response = app()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(path)
                    .header("content-type", "application/json")
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, bytes.to_vec())
    }

    fn refused_naming_the_key(status: StatusCode, body: &[u8]) {
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let body: serde_json::Value = serde_json::from_slice(body).unwrap();
        assert_eq!(body["error"], refusal_words());
        assert!(refusal_words().contains("'$serde_json::private::RawValue'"));
    }

    #[test]
    fn the_key_is_found_where_it_is_a_key_whatever_its_spelling_and_nowhere_else() {
        for holds in [
            r#"{"$serde_json::private::RawValue": "1"}"#,
            r#"{"a": {"b": {"$serde_json::private::RawValue": "\"x\""}}}"#,
            r#"[1, {"$serde_json::private::RawValue": "2"}]"#,
            r#"{"a": 1, "$serde_json::private::RawValue": "2"}"#,
            r#"{"$serde_json::private::RawValue": "1"}"#,
            r#"{"$serde_json::private::RawValue": "1"}"#,
            r#"{"$serde_json::private::RawValue": {"a": 1}}"#,
        ] {
            assert!(holds_raw_value_key(holds.as_bytes()), "{holds}");
        }
        for holds_not in [
            r#"{"text": "$serde_json::private::RawValue"}"#,
            r#"["$serde_json::private::RawValue"]"#,
            r#""$serde_json::private::RawValue""#,
            r#"{"$serde_json::private::RawValue ": "1"}"#,
            r#"{"a": 1}"#,
            "",
            "PK\u{3}\u{4} {\"$serde_json::private::RawValue\": \"1\"}",
        ] {
            assert!(!holds_raw_value_key(holds_not.as_bytes()), "{holds_not}");
        }
    }

    /// What the feature does: the reason for the layer. axum turns it on, and this crate is
    /// never built without axum.
    #[test]
    fn a_value_reads_the_key_s_object_as_the_value_its_string_holds() {
        let read: serde_json::Value =
            serde_json::from_str(r#"{"text": {"$serde_json::private::RawValue": "\"x\""}}"#)
                .unwrap();
        assert_eq!(read["text"], json!("x"), "{read}");
    }

    #[tokio::test]
    async fn a_body_with_the_key_is_refused_at_the_top_nested_in_an_array_and_escaped() {
        for body in [
            r#"{"$serde_json::private::RawValue": "\"x\""}"#,
            r#"{"a": {"b": {"$serde_json::private::RawValue": "\"x\""}}}"#,
            r#"[{"$serde_json::private::RawValue": "\"x\""}]"#,
            r#"{"a": {"$serde_json::private::RawValue": "\"x\""}}"#,
        ] {
            let (status, answer) = post_to("/echo", body.as_bytes().to_vec()).await;
            refused_naming_the_key(status, &answer);
        }
    }

    #[tokio::test]
    async fn a_body_with_the_text_of_the_key_in_a_string_value_and_an_ordinary_one_are_unchanged() {
        for body in [
            r#"{"text": "$serde_json::private::RawValue"}"#,
            r#"{"a": [1, 2.5, null, true, "b"]}"#,
            "not JSON at all",
            "",
        ] {
            let (status, answer) = post_to("/echo", body.as_bytes().to_vec()).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(answer, body.as_bytes(), "the same bytes are handed on");
        }
    }

    #[tokio::test]
    async fn a_route_that_reads_no_body_is_not_given_one_with_the_key() {
        let response = app()
            .oneshot(
                Request::builder()
                    .uri("/nothing")
                    .body(Body::from(r#"{"$serde_json::private::RawValue": "1"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }

    /// A JSON body longer than the door reads: `{"pad": "aaa…", <tail>}`.
    fn long(tail: &str) -> Vec<u8> {
        let mut body = br#"{"pad": ""#.to_vec();
        body.extend(vec![b'a'; AT_THE_DOOR + 1024]);
        body.extend_from_slice(b"\", ");
        body.extend_from_slice(tail.as_bytes());
        body.push(b'}');
        body
    }

    #[tokio::test]
    async fn a_long_body_is_checked_whole_under_its_route_s_limit() {
        let (status, answer) = post_to(
            "/large",
            long(r#""z": {"$serde_json::private::RawValue": "1"}"#),
        )
        .await;
        refused_naming_the_key(status, &answer);

        let ordinary = long(r#""z": "$serde_json::private::RawValue""#);
        let (status, answer) = post_to("/large", ordinary.clone()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(answer, ordinary);

        // Not JSON: handed on, nothing kept, whatever it holds further on.
        let mut zip = b"PK\x03\x04".to_vec();
        zip.extend(long(r#""z": {"$serde_json::private::RawValue": "1"}"#));
        let (status, answer) = post_to("/large", zip.clone()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(answer, zip);

        // A route of the default limit still refuses it for its length, as before.
        let (status, _) = post_to("/echo", ordinary).await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    }
}
