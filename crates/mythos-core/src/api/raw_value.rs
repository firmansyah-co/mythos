//! The door every request body passes: a JSON body that holds the key serde_json keeps for
//! itself, [`RAW_VALUE_KEY`], is refused, and no route's handler is called with it.
//!
//! axum and tauri turn on serde_json's feature `raw_value`, and cargo gives every crate of one
//! build the same serde_json. With it, a `serde_json::Value` reads an object whose one key is
//! `$serde_json::private::RawValue` as the JSON value its string holds: `{"text":
//! {"$serde_json::private::RawValue": "\"x\""}}` says an object as text and is read as the
//! string `x`. Every route of this server that reads a `Value` (a module's forwarded route among
//! them) would be given something other than what was sent. No body of this server's API has
//! that key, so a body that holds it is refused, naming it.
//!
//! The body is scanned, not parsed, by the [`Scanner`] of `mythos_module::raw_value`, which
//! every module shares (re-exported here): it checks nothing a route's reader could skip, so a
//! `1e400` before the key does not hide it. A body whose first byte that is not JSON whitespace
//! is not `{` or `[` holds no object (a module package, a form, a bare string or number) and is
//! not looked at.
//!
//! What it costs. Nothing is read at the door: the body is handed on as it arrives, and every
//! chunk is scanned as the route reads it, with a few bytes of state kept between chunks and no
//! copy of the body. When the key is found the body ends in an error instead of that chunk, so
//! the route's extractor fails, its handler is not called, and its answer is replaced with this
//! one. That holds only while every route reads its whole body before its handler runs, with an
//! extractor whose failure stops the handler (`Json`, `Bytes`, `String` or `Form`, never one
//! inside `Option`, which would run the handler with no body and have its answer replaced; a
//! test in `updates.rs` reads the API's sources for that). A route that never reads its body is
//! not refused: nobody read the key.
//!
//! JSON that reaches a reader without being a request body is checked where it is read, with
//! [`refuse_in_file`]: the files of a slice upload (base64 in its body, which the door does not
//! look into), a project's `io.json` and `runtimes.json` and a retain file on disk, a module
//! package's `module.json` and `checksums.json`, a device catalog manifest. A service module
//! checks the project files it reads from disk with the same [`refuse_in_file`].

use axum::body::{Body, Bytes};
use axum::extract::Request;
use axum::http::StatusCode;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::{BoxError, Json};
use serde_json::json;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};
use tokio_stream::Stream;

pub use mythos_module::raw_value::{
    holds_raw_value_key, refusal_words, refuse_in_file, Scanner, RAW_VALUE_KEY,
};

/// The layer: refuses a body that holds [`RAW_VALUE_KEY`] with 400 and words naming it.
pub async fn refuse(request: Request, next: Next) -> Response {
    let (parts, body) = request.into_parts();
    let found = Arc::new(AtomicBool::new(false));
    let scanned = Scanned {
        body: Box::pin(body.into_data_stream()),
        scanner: Scanner::new(),
        found: Arc::clone(&found),
        done: false,
    };
    let response = next
        .run(Request::from_parts(parts, Body::from_stream(scanned)))
        .await;
    if found.load(Ordering::SeqCst) {
        return refused(refusal_words());
    }
    response
}

fn refused(message: String) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({ "error": message }))).into_response()
}

/// A body handed on chunk by chunk, each one scanned; the chunk in which the key is found is
/// given as an error instead, so whoever reads the body never has it whole.
struct Scanned {
    body: Pin<Box<dyn Stream<Item = Result<Bytes, axum::Error>> + Send>>,
    scanner: Scanner,
    found: Arc<AtomicBool>,
    done: bool,
}

impl Stream for Scanned {
    type Item = Result<Bytes, BoxError>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        if self.done {
            return Poll::Ready(None);
        }
        match self.body.as_mut().poll_next(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Some(Ok(chunk))) => {
                if self.scanner.feed(&chunk) {
                    self.done = true;
                    self.found.store(true, Ordering::SeqCst);
                    return Poll::Ready(Some(Err(refusal_words().into())));
                }
                Poll::Ready(Some(Ok(chunk)))
            }
            Poll::Ready(Some(Err(e))) => {
                self.done = true;
                Poll::Ready(Some(Err(e.into())))
            }
            Poll::Ready(None) => {
                self.done = true;
                Poll::Ready(None)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::{get, post};
    use axum::Router;
    use std::sync::atomic::AtomicUsize;
    use tower::ServiceExt;

    /// axum's default body limit.
    const DEFAULT_LIMIT: usize = 2 * 1024 * 1024;

    /// A route that answers what it was given, one with a larger limit that counts the calls of
    /// its handler, and one that reads no body, behind the layer.
    fn app(calls: Arc<AtomicUsize>) -> Router {
        let echo = |body: Bytes| async move { body };
        let counted = move |body: Bytes| {
            let calls = Arc::clone(&calls);
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                body
            }
        };
        Router::new()
            .route("/echo", post(echo))
            .route(
                "/large",
                post(counted).layer(axum::extract::DefaultBodyLimit::max(16 * 1024 * 1024)),
            )
            .route("/nothing", get(|| async { "nothing read" }))
            .layer(axum::middleware::from_fn(refuse))
    }

    async fn send(app: Router, path: &str, body: Body) -> (StatusCode, Vec<u8>) {
        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(path)
                    .header("content-type", "application/json")
                    .body(body)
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

    async fn post_to(path: &str, body: Vec<u8>) -> (StatusCode, Vec<u8>) {
        send(app(Arc::default()), path, Body::from(body)).await
    }

    fn refused_naming_the_key(status: StatusCode, body: &[u8]) {
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let body: serde_json::Value = serde_json::from_slice(body).unwrap();
        assert_eq!(body["error"], refusal_words());
        assert!(refusal_words().contains("'$serde_json::private::RawValue'"));
    }

    // The bodies of `mythos_module::raw_value`'s tests, sent through the layer.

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

    /// Spellings of the key with JSON's escapes, written escaped in the bytes.
    const ESCAPED: [&str; 4] = [
        r#"{"a": {"\u0024serde_json::private::RawValue": "1"}}"#,
        r#"{"a": {"$serde_json::private::\u0052awValue": "1"}}"#,
        r#"{"a": {"$serde\u005fjson\u003A\u003aprivate::RawValu\u0065": "1"}}"#,
        r#"{"a": {"\u0024\u0073\u0065\u0072\u0064\u0065_json::private::RawValue": "1"}}"#,
    ];

    #[tokio::test]
    async fn a_body_with_the_key_is_refused_however_written_and_after_any_pad() {
        let mut bodies: Vec<Vec<u8>> = vec![
            br#"{"$serde_json::private::RawValue": "\"x\""}"#.to_vec(),
            br#"[{"$serde_json::private::RawValue": "\"x\""}]"#.to_vec(),
        ];
        bodies.extend(ESCAPED.iter().map(|b| b.as_bytes().to_vec()));
        bodies.extend(pads().into_iter().map(|(_, pad)| padded(&pad, KEYED)));
        for body in bodies {
            let (status, answer) = post_to("/echo", body).await;
            refused_naming_the_key(status, &answer);
        }
    }

    #[tokio::test]
    async fn a_body_with_the_key_split_across_chunks_is_refused() {
        let body = ESCAPED[0].as_bytes();
        for at in [1, 9, 10, 12, 20, body.len() - 2] {
            let chunks: Vec<Result<Bytes, std::io::Error>> = vec![
                Ok(Bytes::copy_from_slice(&body[..at])),
                Ok(Bytes::copy_from_slice(&body[at..])),
            ];
            let (status, answer) = send(
                app(Arc::default()),
                "/echo",
                Body::from_stream(tokio_stream::iter(chunks)),
            )
            .await;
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

    /// Nothing is read at the door: a route that reads no body is not refused, as nobody read
    /// the key.
    #[tokio::test]
    async fn a_route_that_reads_no_body_answers_as_it_does_whatever_the_body_holds() {
        let response = app(Arc::default())
            .oneshot(
                Request::builder()
                    .uri("/nothing")
                    .body(Body::from(r#"{"$serde_json::private::RawValue": "1"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }

    /// A JSON body longer than the default limit: `{"pad": 1e400, "big": "aaa…", <tail>}`.
    fn long(tail: &str) -> Vec<u8> {
        let mut body = br#"{"pad": 1e400, "big": ""#.to_vec();
        body.extend(vec![b'a'; DEFAULT_LIMIT + 1024]);
        body.extend_from_slice(b"\", ");
        body.extend_from_slice(tail.as_bytes());
        body.push(b'}');
        body
    }

    #[tokio::test]
    async fn a_long_body_is_scanned_under_its_route_s_limit_and_its_handler_never_called() {
        let calls = Arc::new(AtomicUsize::new(0));
        let (status, answer) = send(
            app(Arc::clone(&calls)),
            "/large",
            Body::from(long(r#""a": {"$serde_json::private::RawValue": "1"}"#)),
        )
        .await;
        refused_naming_the_key(status, &answer);
        assert_eq!(
            calls.load(Ordering::SeqCst),
            0,
            "the handler was not called"
        );

        let ordinary = long(r#""z": "$serde_json::private::RawValue""#);
        let (status, answer) = send(
            app(Arc::clone(&calls)),
            "/large",
            Body::from(ordinary.clone()),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(answer, ordinary);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Not JSON: handed on, not looked at, whatever it holds further on.
        let mut zip = b"PK\x03\x04".to_vec();
        zip.extend(long(r#""z": {"$serde_json::private::RawValue": "1"}"#));
        let (status, answer) =
            send(app(Arc::clone(&calls)), "/large", Body::from(zip.clone())).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(answer, zip);

        // A route of the default limit still refuses it for its length, as before.
        let (status, _) = post_to("/echo", ordinary).await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    }
}
