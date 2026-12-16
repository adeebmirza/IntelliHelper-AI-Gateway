//! Phase 1 contract and integration tests. The upstream is `ih-mock`.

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

const CHAT: &str = r#"{"model":"fixture-model","stream":false,"extra":1,"messages":[{"role":"user","content":"hi"}]}"#;

struct Stack {
    public: SocketAddr,
    admin: SocketAddr,
    mock: Arc<Mock>,
}

async fn boot(script: Script, gateway_key: Option<&str>) -> Stack {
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
        gateway_key,
    )
    .unwrap();
    let public = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let admin = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let public_addr = public.local_addr().unwrap();
    let admin_addr = admin.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = ih_gateway::serve_with(public, admin, config).await;
    });
    Stack {
        public: public_addr,
        admin: admin_addr,
        mock,
    }
}

fn master_key() -> ih_gateway::MasterKey {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("ih-p1-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path: PathBuf = dir.join("key");
    let encoded = base64::engine::general_purpose::STANDARD.encode([0x44; 32]);
    std::fs::write(&path, encoded).unwrap();
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o600);
    std::fs::set_permissions(&path, perms).unwrap();
    load_master_key(&path).unwrap()
}

fn fixture(name: &str) -> Vec<u8> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../contracts/fixtures/openai")
        .join(name);
    std::fs::read(path).unwrap()
}

async fn exchange(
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

fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.as_str())
}

#[tokio::test]
async fn non_stream_body_is_byte_identical() {
    let body = fixture("chat_non_stream.json");
    let stack = boot(
        Script::Bytes {
            status: 200,
            body: Bytes::from(body.clone()),
        },
        None,
    )
    .await;
    let (status, _, got) = exchange(
        stack.public,
        "POST",
        "/v1/chat/completions",
        &[],
        CHAT.as_bytes(),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(got, body);
    let recorded = stack.mock.requests.lock().unwrap();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].body, CHAT.as_bytes());
    let head = recorded[0].head.to_ascii_lowercase();
    assert!(head.contains("post /v1/chat/completions"));
    assert!(head.contains("authorization: bearer upstream-key"));
    assert!(head.contains("accept-encoding: identity"));
}

#[tokio::test]
async fn stream_frames_are_byte_identical() {
    let body = fixture("chat_stream_basic.sse");
    let stack = boot(
        Script::Bytes {
            status: 200,
            body: Bytes::from(body.clone()),
        },
        None,
    )
    .await;
    let (status, _, got) = exchange(
        stack.public,
        "POST",
        "/v1/chat/completions",
        &[],
        br#"{"model":"fixture-model","stream":true,"messages":[]}"#,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(got, body);
}

#[tokio::test]
async fn rejects_bad_json_encoding_and_oversize_without_an_upstream_call() {
    let stack = boot(
        Script::Bytes {
            status: 200,
            body: Bytes::from_static(b"{}"),
        },
        None,
    )
    .await;
    let (status, _, body) =
        exchange(stack.public, "POST", "/v1/chat/completions", &[], b"[]").await;
    assert_eq!(status, 400);
    assert!(body.windows(12).any(|w| w == b"invalid_json"));
    let (status, _, _) = exchange(
        stack.public,
        "POST",
        "/v1/chat/completions",
        &[],
        br#"{"stream":"yes"}"#,
    )
    .await;
    assert_eq!(status, 400);
    let (status, _, _) = exchange(
        stack.public,
        "POST",
        "/v1/chat/completions",
        &[("content-encoding", "gzip")],
        CHAT.as_bytes(),
    )
    .await;
    assert_eq!(status, 415);
    let too_big = tokio::time::timeout(
        Duration::from_secs(2),
        exchange(
            stack.public,
            "POST",
            "/v1/chat/completions",
            &[("content-length", "3000000")],
            b"",
        ),
    )
    .await
    .expect("413 before the body is read");
    let (status, _, body) = too_big;
    assert_eq!(status, 413);
    assert!(body
        .windows(17)
        .any(|window| window == b"request_too_large"));
    assert_eq!(stack.mock.connection_count(), 0);
}

#[tokio::test]
async fn strips_client_credentials_and_forwards_the_allowlist() {
    let stack = boot(
        Script::Bytes {
            status: 200,
            body: Bytes::from_static(b"{}"),
        },
        None,
    )
    .await;
    let (status, _, _) = exchange(
        stack.public,
        "POST",
        "/v1/chat/completions",
        &[
            ("authorization", "Bearer client-key"),
            ("x-api-key", "client-key"),
            ("cookie", "ih_session=secret"),
            ("x-forwarded-for", "203.0.113.8"),
            ("anthropic-user-profile-id", "person"),
            ("anthropic-beta", "fine"),
            ("content-type", "application/json"),
            ("content-encoding", "identity"),
        ],
        CHAT.as_bytes(),
    )
    .await;
    assert_eq!(status, 200);
    let head = stack.mock.requests.lock().unwrap()[0]
        .head
        .to_ascii_lowercase();
    assert!(head.contains("authorization: bearer upstream-key"));
    assert!(!head.contains("client-key"));
    assert!(!head.contains("cookie"));
    assert!(!head.contains("x-forwarded-for"));
    assert!(!head.contains("anthropic-user-profile-id"));
    assert!(head.contains("anthropic-beta: fine"));
    assert!(head.contains("content-type: application/json"));
    assert_eq!(stack.mock.requests.lock().unwrap()[0].body, CHAT.as_bytes());
}

#[tokio::test]
async fn request_id_is_kept_or_replaced() {
    let stack = boot(
        Script::Bytes {
            status: 200,
            body: Bytes::from_static(b"{}"),
        },
        None,
    )
    .await;
    let (_, headers, _) = exchange(
        stack.public,
        "POST",
        "/v1/chat/completions",
        &[("x-request-id", "req_ok-1")],
        CHAT.as_bytes(),
    )
    .await;
    assert_eq!(header(&headers, "x-request-id"), Some("req_ok-1"));
    let (_, headers, _) = exchange(
        stack.public,
        "POST",
        "/v1/chat/completions",
        &[("x-request-id", "bad id")],
        CHAT.as_bytes(),
    )
    .await;
    let id = header(&headers, "x-request-id").unwrap();
    assert_ne!(id, "bad id");
    assert_eq!(id.len(), 36);
    assert_eq!(&id[14..15], "7");
}

#[tokio::test]
async fn gateway_key_is_required_when_configured() {
    let stack = boot(
        Script::Bytes {
            status: 200,
            body: Bytes::from_static(b"{}"),
        },
        Some("client-secret"),
    )
    .await;
    let (status, _, body) = exchange(
        stack.public,
        "POST",
        "/v1/chat/completions",
        &[],
        CHAT.as_bytes(),
    )
    .await;
    assert_eq!(status, 401);
    assert!(!String::from_utf8_lossy(&body).contains("client-secret"));
    assert_eq!(stack.mock.connection_count(), 0);
    let (status, _, _) = exchange(
        stack.public,
        "POST",
        "/v1/chat/completions",
        &[("x-api-key", "client-secret")],
        CHAT.as_bytes(),
    )
    .await;
    assert_eq!(status, 200);
    let head = stack.mock.requests.lock().unwrap()[0]
        .head
        .to_ascii_lowercase();
    assert!(!head.contains("client-secret"));
}

#[tokio::test]
async fn stall_is_504_and_the_upstream_is_closed() {
    let stack = boot(Script::StallHeaders, None).await;
    let (status, _, body) = exchange(
        stack.public,
        "POST",
        "/v1/chat/completions",
        &[],
        CHAT.as_bytes(),
    )
    .await;
    assert_eq!(status, 504);
    assert!(String::from_utf8_lossy(&body).contains("upstream_timeout"));
    let deadline = Instant::now() + Duration::from_secs(1);
    while stack.mock.active() != 0 {
        if Instant::now() > deadline {
            panic!("upstream still active after 504");
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(stack.mock.connection_count(), 1);
}

#[tokio::test]
async fn reset_before_headers_is_504_and_not_retried() {
    let stack = boot(Script::RstBeforeHeaders, None).await;
    let (status, _, _) = exchange(
        stack.public,
        "POST",
        "/v1/chat/completions",
        &[],
        CHAT.as_bytes(),
    )
    .await;
    assert_eq!(status, 504);
    assert_eq!(stack.mock.connection_count(), 1);
}

#[tokio::test]
async fn upstream_503_is_forwarded_once() {
    let body = b"{\"error\":\"busy\"}";
    let stack = boot(
        Script::StatusThenOk {
            first_status: 503,
            body: Bytes::from_static(body),
        },
        None,
    )
    .await;
    let (status, _, got) = exchange(
        stack.public,
        "POST",
        "/v1/chat/completions",
        &[],
        CHAT.as_bytes(),
    )
    .await;
    assert_eq!(status, 503);
    assert_eq!(got, body);
    assert_eq!(stack.mock.connection_count(), 1);
}

#[tokio::test]
async fn error_after_the_first_chunk_is_forwarded_once() {
    let first = b"data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\n";
    let rest = b"data: {\"error\":{\"message\":\"nope\",\"type\":\"upstream_error\",\"code\":\"upstream_error\"}}\n\n";
    let stack = boot(
        Script::AfterChunk {
            first: Bytes::from_static(first),
            rest: Bytes::from_static(rest),
        },
        None,
    )
    .await;
    let (status, _, got) = exchange(
        stack.public,
        "POST",
        "/v1/chat/completions",
        &[],
        CHAT.as_bytes(),
    )
    .await;
    assert_eq!(status, 200);
    let mut expected = first.to_vec();
    expected.extend_from_slice(rest);
    assert_eq!(got, expected);
    assert_eq!(stack.mock.connection_count(), 1);
}

#[tokio::test]
async fn client_abort_is_seen_by_the_mock_within_a_second() {
    let stack = boot(Script::Drip, None).await;
    let mut stream = TcpStream::connect(stack.public).await.unwrap();
    let body = CHAT.as_bytes();
    let request = format!(
        "POST /v1/chat/completions HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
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
async fn ready_and_metrics_are_on_the_admin_port_only() {
    let stack = boot(
        Script::Bytes {
            status: 200,
            body: Bytes::from_static(b"{}"),
        },
        None,
    )
    .await;
    let (status, _, body) = exchange(stack.admin, "GET", "/readyz", &[], b"").await;
    assert_eq!(status, 200);
    assert_eq!(body, br#"{"status":"ok"}"#);
    let (status, _, _) = exchange(stack.public, "GET", "/metrics", &[], b"").await;
    assert_eq!(status, 404);
    let (status, _, _) = exchange(stack.public, "GET", "/readyz", &[], b"").await;
    assert_eq!(status, 404);
    let _ = exchange(
        stack.public,
        "POST",
        "/v1/chat/completions",
        &[],
        CHAT.as_bytes(),
    )
    .await;
    let (status, _, metrics) = exchange(stack.admin, "GET", "/metrics", &[], b"").await;
    assert_eq!(status, 200);
    let text = String::from_utf8(metrics).unwrap();
    assert!(text.contains("ih_overhead_header_to_upstream_seconds"));
    assert!(text.contains("ih_ttfb_seconds"));
    let bound = ih_gateway::p99_upper_bound(&text, "ih_overhead_header_to_upstream_seconds");
    assert!(bound.unwrap() < 0.015);
}
