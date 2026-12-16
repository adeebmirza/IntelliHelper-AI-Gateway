//! Phase 2 contract and integration tests. The upstream is `ih-mock`.
//! The 100-stream test is the CI messages smoke, not the lab gate.

use base64::Engine;
use bytes::Bytes;
use ih_gateway::{load_master_key, Config};
use ih_mock::{serve, Mock, Script};
use std::net::SocketAddr;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const MESSAGES: &str =
    r#"{"model":"fixture-model","max_tokens":16,"messages":[{"role":"user","content":"hi"}]}"#;

struct Stack {
    public: SocketAddr,
    mock: Arc<Mock>,
}

async fn boot(script: Script) -> Stack {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = listener.local_addr().unwrap();
    let mock = Arc::new(Mock::new());
    let mock_task = Arc::clone(&mock);
    tokio::spawn(async move {
        serve(listener, script, mock_task).await;
    });
    let config = Config::open_upstream(
        master_key(),
        &format!("http://{mock_addr}/v1"),
        "upstream-key",
        Duration::from_millis(400),
        Duration::from_secs(3),
        None,
    )
    .unwrap();
    let public = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let public_addr = public.local_addr().unwrap();
    let admin = TcpListener::bind("127.0.0.1:0").await.unwrap();
    tokio::spawn(async move {
        let _ = ih_gateway::serve_with(public, admin, config).await;
    });
    Stack {
        public: public_addr,
        mock,
    }
}

fn master_key() -> ih_gateway::MasterKey {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("ih-p2-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("key");
    let encoded = base64::engine::general_purpose::STANDARD.encode([0x45; 32]);
    std::fs::write(&path, encoded).unwrap();
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o600);
    std::fs::set_permissions(&path, perms).unwrap();
    load_master_key(&path).unwrap()
}

fn fixture(name: &str) -> Vec<u8> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../contracts/fixtures/anthropic")
        .join(name);
    std::fs::read(path).unwrap()
}

async fn exchange(
    addr: SocketAddr,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: &[u8],
) -> (u16, Vec<u8>) {
    let (status, _, body) = read_exchange(addr, method, path, headers, body).await;
    (status, body)
}

async fn read_exchange(
    addr: SocketAddr,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: &[u8],
) -> (u16, Vec<(String, String)>, Vec<u8>) {
    let declared_length = headers
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("content-length"));
    let mut request =
        format!("{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n");
    if !declared_length {
        request.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    for (name, value) in headers {
        request.push_str(name);
        request.push_str(": ");
        request.push_str(value);
        request.push_str("\r\n");
    }
    request.push_str("\r\n");
    let mut stream = TcpStream::connect(addr).await.unwrap();
    stream.write_all(request.as_bytes()).await.unwrap();
    stream.write_all(body).await.unwrap();
    read_response(&mut stream).await
}

async fn read_response(stream: &mut TcpStream) -> (u16, Vec<(String, String)>, Vec<u8>) {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 2048];
    let header_end = loop {
        let n = stream.read(&mut tmp).await.unwrap();
        if n == 0 {
            break None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|window| window == b"\r\n\r\n") {
            break Some(pos + 4);
        }
    };
    let Some(header_end) = header_end else {
        return (0, Vec::new(), buf);
    };
    let head = String::from_utf8_lossy(&buf[..header_end]).into_owned();
    let status: u16 = head.split_whitespace().nth(1).unwrap().parse().unwrap();
    let mut headers = Vec::new();
    let mut length = None;
    let mut chunked = false;
    for line in head.split("\r\n").skip(1) {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let name = name.trim().to_ascii_lowercase();
        let value = value.trim().to_string();
        if name == "content-length" {
            length = value.parse().ok();
        }
        if name == "transfer-encoding" && value.to_ascii_lowercase().contains("chunked") {
            chunked = true;
        }
        headers.push((name, value));
    }
    let mut raw = buf[header_end..].to_vec();
    if chunked {
        let body = read_chunked(stream, &mut raw).await;
        return (status, headers, body);
    }
    if let Some(length) = length {
        while raw.len() < length {
            let n = stream.read(&mut tmp).await.unwrap();
            if n == 0 {
                break;
            }
            raw.extend_from_slice(&tmp[..n]);
        }
        raw.truncate(length);
        return (status, headers, raw);
    }
    loop {
        let n = stream.read(&mut tmp).await.unwrap();
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&tmp[..n]);
    }
    (status, headers, raw)
}

async fn read_chunked(stream: &mut TcpStream, pending: &mut Vec<u8>) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        let line = read_line(stream, pending).await;
        let size = usize::from_str_radix(line.split(';').next().unwrap().trim(), 16).unwrap();
        if size == 0 {
            let _ = read_line(stream, pending).await;
            break;
        }
        while pending.len() < size + 2 {
            let mut tmp = [0u8; 1024];
            let n = stream.read(&mut tmp).await.unwrap();
            if n == 0 {
                break;
            }
            pending.extend_from_slice(&tmp[..n]);
        }
        out.extend_from_slice(&pending[..size]);
        pending.drain(..size + 2);
    }
    out
}

async fn read_line(stream: &mut TcpStream, pending: &mut Vec<u8>) -> String {
    loop {
        if let Some(pos) = pending.windows(2).position(|window| window == b"\r\n") {
            let line = String::from_utf8_lossy(&pending[..pos]).into_owned();
            pending.drain(..pos + 2);
            return line;
        }
        let mut tmp = [0u8; 256];
        let n = stream.read(&mut tmp).await.unwrap();
        if n == 0 {
            return String::from_utf8_lossy(pending).into_owned();
        }
        pending.extend_from_slice(&tmp[..n]);
    }
}

#[tokio::test]
async fn messages_non_stream_is_byte_identical() {
    let body = fixture("messages_non_stream.json");
    let stack = boot(Script::Bytes {
        status: 200,
        body: Bytes::from(body.clone()),
    })
    .await;
    let (status, got) = exchange(
        stack.public,
        "POST",
        "/v1/messages",
        &[],
        MESSAGES.as_bytes(),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(got, body);
    let recorded = stack.mock.requests.lock().unwrap();
    assert_eq!(recorded[0].body, MESSAGES.as_bytes());
    let head = recorded[0].head.to_ascii_lowercase();
    assert!(head.contains("post /v1/messages "));
    assert!(head.contains("x-api-key: upstream-key"));
    assert!(head.contains("anthropic-version: 2023-06-01"));
    assert!(!head.contains("authorization"));
    assert!(head.contains("accept-encoding: identity"));
}

#[tokio::test]
async fn messages_stream_frames_are_byte_identical() {
    let body = fixture("messages_stream_basic.sse");
    let text = String::from_utf8(body.clone()).unwrap();
    assert!(text.contains("message_start"));
    assert!(text.contains("text_delta"));
    assert!(text.contains("\"output_tokens\":2"));
    assert!(text.contains("message_stop"));
    let stack = boot(Script::Bytes {
        status: 200,
        body: Bytes::from(body.clone()),
    })
    .await;
    let (status, got) = exchange(
        stack.public,
        "POST",
        "/v1/messages",
        &[],
        br#"{"model":"fixture-model","max_tokens":16,"stream":true,"messages":[]}"#,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(got, body);
}

#[tokio::test]
async fn count_tokens_is_byte_identical() {
    let body = fixture("count_tokens.json");
    let stack = boot(Script::Bytes {
        status: 200,
        body: Bytes::from(body.clone()),
    })
    .await;
    let (status, got) = exchange(
        stack.public,
        "POST",
        "/v1/messages/count_tokens",
        &[],
        MESSAGES.as_bytes(),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(got, body);
    let head = stack.mock.requests.lock().unwrap()[0]
        .head
        .to_ascii_lowercase();
    assert!(head.contains("post /v1/messages/count_tokens "));
    assert!(head.contains("x-api-key: upstream-key"));
}

#[tokio::test]
async fn client_version_is_forwarded_and_credentials_are_stripped() {
    let stack = boot(Script::Bytes {
        status: 200,
        body: Bytes::from_static(b"{}"),
    })
    .await;
    let (status, _) = exchange(
        stack.public,
        "POST",
        "/v1/messages",
        &[
            ("authorization", "Bearer client-key"),
            ("x-api-key", "client-key"),
            ("cookie", "ih_session=secret"),
            ("anthropic-version", "2026-10-21"),
            ("anthropic-beta", "fine"),
            ("anthropic-user-profile-id", "person"),
        ],
        MESSAGES.as_bytes(),
    )
    .await;
    assert_eq!(status, 200);
    let head = stack.mock.requests.lock().unwrap()[0]
        .head
        .to_ascii_lowercase();
    assert!(head.contains("anthropic-version: 2026-10-21"));
    assert!(!head.contains("2023-06-01"));
    assert!(head.contains("anthropic-beta: fine"));
    assert!(head.contains("x-api-key: upstream-key"));
    assert!(!head.contains("client-key"));
    assert!(!head.contains("authorization"));
    assert!(!head.contains("cookie"));
    assert!(!head.contains("anthropic-user-profile-id"));
}

#[tokio::test]
async fn batches_are_501_and_models_follow_the_version_header() {
    let stack = boot(Script::Bytes {
        status: 200,
        body: Bytes::from_static(b"{}"),
    })
    .await;
    let (status, body) = exchange(
        stack.public,
        "POST",
        "/v1/messages/batches",
        &[],
        MESSAGES.as_bytes(),
    )
    .await;
    assert_eq!(status, 501);
    let text = String::from_utf8(body).unwrap();
    assert!(text.contains("not_implemented_error"));
    assert!(!text.contains("\"code\""));
    assert_eq!(stack.mock.connection_count(), 0);

    let (status, body) = exchange(stack.public, "GET", "/v1/models", &[], b"").await;
    assert_eq!(status, 200);
    let text = String::from_utf8(body).unwrap();
    assert!(text.contains("\"object\":\"list\""));
    assert!(text.contains("\"id\":\"fixture-model\""));
    assert!(text.contains("\"owned_by\":\"intellihelper\""));
    assert!(!text.contains("display_name"));

    let (status, body) = exchange(
        stack.public,
        "GET",
        "/v1/models/missing-model",
        &[("anthropic-version", "2023-06-01")],
        b"",
    )
    .await;
    assert_eq!(status, 404);
    let text = String::from_utf8(body).unwrap();
    assert!(text.contains("not_found_error"));
    assert!(text.contains("\"type\":\"error\""));
    assert!(!text.contains("\"code\""));

    let (status, body) = exchange(
        stack.public,
        "GET",
        "/v1/models/fixture-model",
        &[("anthropic-version", "2023-06-01")],
        b"",
    )
    .await;
    assert_eq!(status, 200);
    let text = String::from_utf8(body).unwrap();
    assert!(text.contains("\"type\":\"model\""));
    assert!(text.contains("\"display_name\":\"fixture-model\""));
    assert!(!text.contains("owned_by"));
    assert_eq!(stack.mock.connection_count(), 0);
}

#[tokio::test]
async fn bad_json_uses_the_anthropic_shape() {
    let stack = boot(Script::Bytes {
        status: 200,
        body: Bytes::from_static(b"{}"),
    })
    .await;
    let (status, body) = exchange(stack.public, "POST", "/v1/messages", &[], b"[]").await;
    assert_eq!(status, 400);
    let text = String::from_utf8(body).unwrap();
    assert!(text.starts_with("{\"type\":\"error\""));
    assert!(text.contains("invalid_request_error"));
    assert!(!text.contains("\"code\""));
    assert_eq!(stack.mock.connection_count(), 0);
}

#[tokio::test]
async fn upstream_400_is_forwarded_unchanged() {
    let body =
        br#"{"type":"error","error":{"type":"invalid_request_error","message":"from-upstream"}}"#;
    let stack = boot(Script::Bytes {
        status: 400,
        body: Bytes::from_static(body),
    })
    .await;
    let (status, got) = exchange(
        stack.public,
        "POST",
        "/v1/messages",
        &[],
        MESSAGES.as_bytes(),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(got, body);
    assert_eq!(stack.mock.connection_count(), 1);
}

#[tokio::test]
async fn mid_stream_reset_writes_an_anthropic_error_event() {
    let first = b"event: message_start\ndata: {\"type\":\"message_start\"}\n\n";
    let stack = boot(Script::ChunkThenReset {
        first: Bytes::from_static(first),
    })
    .await;
    let (status, got) = exchange(
        stack.public,
        "POST",
        "/v1/messages",
        &[],
        MESSAGES.as_bytes(),
    )
    .await;
    assert_eq!(status, 200);
    let text = String::from_utf8(got).unwrap();
    assert!(text.contains("event: message_start"), "{text:?}");
    assert!(text.contains("event: error"));
    assert!(text.contains("\"type\":\"api_error\""));
    assert!(!text.contains("[DONE]"));
    assert_eq!(stack.mock.connection_count(), 1);
}

#[tokio::test]
async fn client_abort_during_messages_is_seen_within_a_second() {
    let stack = boot(Script::Drip).await;
    let mut stream = TcpStream::connect(stack.public).await.unwrap();
    let body = MESSAGES.as_bytes();
    let request = format!(
        "POST /v1/messages HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(request.as_bytes()).await.unwrap();
    stream.write_all(body).await.unwrap();
    let mut buf = Vec::new();
    let mut tmp = [0u8; 256];
    loop {
        let n = stream.read(&mut tmp).await.unwrap();
        buf.extend_from_slice(&tmp[..n]);
        if buf.windows(4).any(|window| window == b"\r\n\r\n") {
            break;
        }
    }
    let abort_at = Instant::now();
    drop(stream);
    let deadline = abort_at + Duration::from_secs(1);
    loop {
        if let Some(seen) = *stack.mock.disconnect_at.lock().unwrap() {
            assert!(seen.saturating_duration_since(abort_at) < Duration::from_secs(1));
            return;
        }
        if Instant::now() > deadline {
            panic!("mock did not observe the client abort");
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn messages_without_a_snapshot_are_not_ready() {
    let config = Config::process_only(master_key());
    let public = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = public.local_addr().unwrap();
    let admin = TcpListener::bind("127.0.0.1:0").await.unwrap();
    tokio::spawn(async move {
        let _ = ih_gateway::serve_with(public, admin, config).await;
    });
    let (status, body) = exchange(addr, "POST", "/v1/messages", &[], MESSAGES.as_bytes()).await;
    assert_eq!(status, 503);
    let text = String::from_utf8(body).unwrap();
    assert!(text.contains("\"type\":\"api_error\""));
    assert!(!text.contains("\"code\""));
}

#[tokio::test]
async fn messages_stream_smoke_one_hundred_concurrent() {
    let body = fixture("messages_stream_basic.sse");
    let stack = boot(Script::Bytes {
        status: 200,
        body: Bytes::from(body.clone()),
    })
    .await;
    let (status, _) = exchange(
        stack.public,
        "POST",
        "/v1/messages",
        &[],
        MESSAGES.as_bytes(),
    )
    .await;
    assert_eq!(status, 200);
    let mut tasks = Vec::with_capacity(100);
    for _ in 0..100 {
        let addr = stack.public;
        let expected = body.clone();
        tasks.push(tokio::spawn(async move {
            let (status, got) = exchange(
                addr,
                "POST",
                "/v1/messages",
                &[],
                br#"{"model":"fixture-model","max_tokens":16,"stream":true,"messages":[]}"#,
            )
            .await;
            assert_eq!(status, 200);
            assert_eq!(got, expected);
        }));
    }
    for task in tasks {
        task.await.unwrap();
    }
}
