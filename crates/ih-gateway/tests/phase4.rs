//! Phase 4. Retries, fallback, the commit point, and model splice.
//! Snapshots are files. No control plane.

use base64::Engine;
use bytes::Bytes;
use ih_gateway::{load_master_key, Config, State};
use ih_mock::{serve, Mock, Script};
use std::net::SocketAddr;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const CHAT: &str = r#"{"model":"fixture-model","messages":[]}"#;

struct Stack {
    public: SocketAddr,
    mock_addr: SocketAddr,
    mock: Arc<Mock>,
    state: Arc<State>,
}

async fn boot(script: Script, body: String) -> Stack {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = listener.local_addr().unwrap();
    let mock = Arc::new(Mock::new());
    let mock_task = Arc::clone(&mock);
    tokio::spawn(async move {
        serve(listener, script, mock_task).await;
    });
    let path = write_file(&body.replace("{mock}", &mock_addr.to_string()));
    let config = Config::dev_file(master_key(), &path).unwrap();
    let state = ih_gateway::prepare(config).unwrap();
    let public = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let public_addr = public.local_addr().unwrap();
    let admin = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let served = Arc::clone(&state);
    tokio::spawn(async move {
        let _ = ih_gateway::serve_state(public, admin, served).await;
    });
    Stack {
        public: public_addr,
        mock_addr,
        mock,
        state,
    }
}

fn write_file(body: &str) -> PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("ih-p4-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("snapshot.json");
    std::fs::write(&path, body).unwrap();
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o600);
    std::fs::set_permissions(&path, perms).unwrap();
    path
}

fn master_key() -> ih_gateway::MasterKey {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("ih-p4-key-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("key");
    let encoded = base64::engine::general_purpose::STANDARD.encode([0x47; 32]);
    std::fs::write(&path, encoded).unwrap();
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o600);
    std::fs::set_permissions(&path, perms).unwrap();
    load_master_key(&path).unwrap()
}

fn shell(deployments: &str, routes: &str) -> String {
    format!(
        r#"{{
  "schema_major": 1,
  "schema_minor": 0,
  "revision": 1,
  "compiled_at": "2026-12-16T00:00:00Z",
  "organizations": [{{"id": "00000000-0000-0000-0000-000000000001", "request_body_retention": "off"}}],
  "teams": [{{"id": "00000000-0000-0000-0000-000000000002", "org_id": "00000000-0000-0000-0000-000000000001"}}],
  "projects": [{{"id": "00000000-0000-0000-0000-000000000003", "org_id": "00000000-0000-0000-0000-000000000001", "team_id": "00000000-0000-0000-0000-000000000002", "environment": "development", "ip_allowlist": []}}],
  "keys": [],
  "credentials": [
    {{
      "id": "00000000-0000-0000-0000-000000000004",
      "org_id": "00000000-0000-0000-0000-000000000001",
      "provider": "openai_compatible",
      "base_url": "http://{{mock}}/v1",
      "server_name": "127.0.0.1",
      "pinned_addr": "{{mock}}",
      "secret": "upstream-key",
      "anthropic_version_default": null
    }},
    {{
      "id": "00000000-0000-0000-0000-000000000006",
      "org_id": "00000000-0000-0000-0000-000000000001",
      "provider": "anthropic_compatible",
      "base_url": "http://{{mock}}/v1",
      "server_name": "127.0.0.1",
      "pinned_addr": "{{mock}}",
      "secret": "upstream-key",
      "anthropic_version_default": "2023-06-01"
    }}
  ],
  "deployments": [{deployments}],
  "routes": [{routes}],
  "limits": [],
  "prices": []
}}"#
    )
}

fn chat_deployment(id: &str, credential: &str, provider_model: &str, family: &str) -> String {
    format!(
        r#"{{
      "id": "{id}",
      "org_id": "00000000-0000-0000-0000-000000000001",
      "credential_id": "{credential}",
      "provider_model": "{provider_model}",
      "capability": "text.chat",
      "family": "{family}"
    }}"#
    )
}

fn chat_route(model: &str, attempts: u8, per_try: u64, total: u64, targets: &str) -> String {
    format!(
        r#"{{
      "project_id": "00000000-0000-0000-0000-000000000003",
      "public_model": "{model}",
      "capability": "text.chat",
      "strategy": "priority",
      "max_attempts": {attempts},
      "per_try_timeout_ms": {per_try},
      "total_timeout_ms": {total},
      "targets": [{targets}]
    }}"#
    )
}

fn target(position: u8, deployment: &str) -> String {
    format!(r#"{{"position": {position}, "deployment_id": "{deployment}", "weight": 1}}"#)
}

fn one_family(
    id: &str,
    credential: &str,
    family: &str,
    attempts: u8,
    per_try: u64,
    total: u64,
    provider_model: &str,
) -> String {
    shell(
        &chat_deployment(id, credential, provider_model, family),
        &chat_route("fixture-model", attempts, per_try, total, &target(0, id)),
    )
}

fn one_openai(attempts: u8, per_try: u64, total: u64, provider_model: &str) -> String {
    one_family(
        "00000000-0000-0000-0000-000000000005",
        "00000000-0000-0000-0000-000000000004",
        "openai",
        attempts,
        per_try,
        total,
        provider_model,
    )
}

fn one_anthropic(attempts: u8, per_try: u64, total: u64) -> String {
    one_family(
        "00000000-0000-0000-0000-000000000007",
        "00000000-0000-0000-0000-000000000006",
        "anthropic",
        attempts,
        per_try,
        total,
        "fixture-model",
    )
}

fn two_openai(attempts: u8, per_try: u64, total: u64) -> String {
    let deployments = format!(
        "{},{}",
        chat_deployment(
            "00000000-0000-0000-0000-000000000005",
            "00000000-0000-0000-0000-000000000004",
            "fixture-model",
            "openai",
        ),
        chat_deployment(
            "00000000-0000-0000-0000-000000000009",
            "00000000-0000-0000-0000-000000000004",
            "fixture-model",
            "openai",
        ),
    );
    let targets = format!(
        "{},{}",
        target(0, "00000000-0000-0000-0000-000000000005"),
        target(1, "00000000-0000-0000-0000-000000000009"),
    );
    shell(
        &deployments,
        &chat_route("fixture-model", attempts, per_try, total, &targets),
    )
}

async fn exchange(addr: SocketAddr, path: &str, host: &str, body: &[u8]) -> (u16, Vec<u8>) {
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: {host}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let mut stream = TcpStream::connect(addr).await.unwrap();
    stream.write_all(request.as_bytes()).await.unwrap();
    stream.write_all(body).await.unwrap();
    let mut buf = Vec::new();
    let mut tmp = [0u8; 2048];
    loop {
        let n = stream.read(&mut tmp).await.unwrap();
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    let head_end = buf
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .unwrap();
    let head = std::str::from_utf8(&buf[..head_end]).unwrap();
    let status: u16 = head.split_whitespace().nth(1).unwrap().parse().unwrap();
    let mut body_out = buf[head_end + 4..].to_vec();
    if let Some(length) = content_length(head) {
        body_out.truncate(length);
    }
    (status, body_out)
}

fn content_length(head: &str) -> Option<usize> {
    for line in head.lines() {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        if name.eq_ignore_ascii_case("content-length") {
            return value.trim().parse().ok();
        }
    }
    None
}

fn header_value(head: &str, want: &str) -> Option<String> {
    for line in head.lines() {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        if name.eq_ignore_ascii_case(want) {
            return Some(value.trim().to_string());
        }
    }
    None
}

#[tokio::test]
async fn status_503_then_success_is_one_client_body() {
    let ok = br#"{"id":"ok"}"#;
    let stack = boot(
        Script::StatusThenOk {
            first_status: 503,
            body: Bytes::from_static(ok),
        },
        one_openai(2, 30_000, 60_000, "fixture-model"),
    )
    .await;
    let (status, body) = exchange(
        stack.public,
        "/v1/chat/completions",
        "localhost",
        CHAT.as_bytes(),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body, ok);
    assert_eq!(stack.mock.connection_count(), 2);
}

#[tokio::test]
async fn stream_error_after_the_first_byte_does_not_retry() {
    let first = b"event: message_start\ndata: {\"type\":\"message_start\"}\n\n";
    let stack = boot(
        Script::ChunkThenReset {
            first: Bytes::from_static(first),
        },
        one_anthropic(3, 30_000, 60_000),
    )
    .await;
    let (status, body) = exchange(stack.public, "/v1/messages", "localhost", CHAT.as_bytes()).await;
    assert_eq!(status, 200);
    let text = String::from_utf8(body).unwrap();
    assert!(text.contains("event: message_start"), "{text:?}");
    assert!(text.contains("event: error"));
    assert!(text.contains("api_error"));
    assert!(!text.contains("[DONE]"));
    assert_eq!(stack.mock.connection_count(), 1);
}

#[tokio::test]
async fn one_hundred_mid_stream_errors_open_no_extra_upstreams() {
    let first = b"event: message_start\ndata: {\"type\":\"message_start\"}\n\n";
    let stack = boot(
        Script::ChunkThenReset {
            first: Bytes::from_static(first),
        },
        one_anthropic(3, 30_000, 60_000),
    )
    .await;
    let mut tasks = Vec::with_capacity(100);
    for _ in 0..100 {
        let addr = stack.public;
        tasks.push(tokio::spawn(async move {
            let (status, body) = exchange(addr, "/v1/messages", "localhost", CHAT.as_bytes()).await;
            assert_eq!(status, 200);
            let text = String::from_utf8(body).unwrap();
            assert!(text.contains("event: message_start"));
            assert!(text.contains("event: error"));
            assert!(!text.contains("[DONE]"));
        }));
    }
    for task in tasks {
        task.await.unwrap();
    }
    assert_eq!(stack.mock.connection_count(), 100);
}

#[tokio::test]
async fn timeout_before_headers_falls_back_to_the_second_deployment() {
    let ok = br#"{"id":"fallback"}"#;
    let stack = boot(
        Script::StallFirst {
            body: Bytes::from_static(ok),
        },
        two_openai(2, 300, 10_000),
    )
    .await;
    let (status, body) = exchange(
        stack.public,
        "/v1/chat/completions",
        "localhost",
        CHAT.as_bytes(),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body, ok);
    assert_eq!(stack.mock.connection_count(), 2);
}

#[tokio::test]
async fn mixed_family_publish_keeps_the_previous_snapshot() {
    let ok = br#"{"id":"kept"}"#;
    let stack = boot(
        Script::Bytes {
            status: 200,
            body: Bytes::from_static(ok),
        },
        one_openai(1, 30_000, 60_000, "fixture-model"),
    )
    .await;
    let (status, body) = exchange(
        stack.public,
        "/v1/chat/completions",
        "localhost",
        CHAT.as_bytes(),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body, ok);
    assert_eq!(stack.mock.connection_count(), 1);

    let mixed = shell(
        &format!(
            "{},{}",
            chat_deployment(
                "00000000-0000-0000-0000-000000000005",
                "00000000-0000-0000-0000-000000000004",
                "fixture-model",
                "openai",
            ),
            chat_deployment(
                "00000000-0000-0000-0000-000000000007",
                "00000000-0000-0000-0000-000000000006",
                "fixture-model",
                "anthropic",
            ),
        ),
        &format!(
            "{},{}",
            chat_route(
                "fixture-model",
                2,
                30_000,
                60_000,
                &format!(
                    "{},{}",
                    target(0, "00000000-0000-0000-0000-000000000005"),
                    target(1, "00000000-0000-0000-0000-000000000007"),
                ),
            ),
            chat_route(
                "only-rejected",
                1,
                30_000,
                60_000,
                &target(0, "00000000-0000-0000-0000-000000000005"),
            ),
        ),
    );
    let err = ih_gateway::try_publish_bytes(&stack.state, mixed.as_bytes());
    assert!(matches!(err, Err(ih_gateway::BootError::SnapshotRoutes(_))));

    let (status, body) = exchange(
        stack.public,
        "/v1/chat/completions",
        "localhost",
        br#"{"model":"only-rejected","messages":[]}"#,
    )
    .await;
    assert_eq!(status, 404);
    let text = String::from_utf8(body).unwrap();
    assert!(text.contains("model_not_found"));
    assert_eq!(stack.mock.connection_count(), 1);

    let (status, body) = exchange(
        stack.public,
        "/v1/chat/completions",
        "localhost",
        CHAT.as_bytes(),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body, ok);
}

#[tokio::test]
async fn upstream_host_is_the_pinned_server_name() {
    let mut snapshot = one_openai(1, 30_000, 60_000, "fixture-model");
    snapshot = snapshot.replacen(
        "\"server_name\": \"127.0.0.1\"",
        "\"server_name\": \"pinned.example\"",
        1,
    );
    let stack = boot(
        Script::Bytes {
            status: 200,
            body: Bytes::from_static(b"{}"),
        },
        snapshot,
    )
    .await;
    let (status, _) = exchange(
        stack.public,
        "/v1/chat/completions",
        "evil.example",
        CHAT.as_bytes(),
    )
    .await;
    assert_eq!(status, 200);
    let recorded = stack.mock.requests.lock().unwrap();
    let head = recorded[0].head.to_ascii_lowercase();
    let host = header_value(&head, "host").unwrap();
    assert_eq!(host, format!("pinned.example:{}", stack.mock_addr.port()));
    assert!(!head.contains("evil.example"));
    assert!(!head.contains("127.0.0.1"));
    drop(recorded);
}

#[tokio::test]
async fn spliced_content_length_matches_the_written_buffer() {
    let stack = boot(
        Script::Bytes {
            status: 200,
            body: Bytes::from_static(b"{}"),
        },
        one_openai(1, 30_000, 60_000, r#"say\"hi"#),
    )
    .await;
    let (status, _) = exchange(
        stack.public,
        "/v1/chat/completions",
        "localhost",
        CHAT.as_bytes(),
    )
    .await;
    assert_eq!(status, 200);
    let recorded = stack.mock.requests.lock().unwrap();
    let expected = br#"{"model":"say\"hi","messages":[]}"#;
    assert_eq!(recorded[0].body, expected);
    let length = header_value(&recorded[0].head, "content-length")
        .unwrap()
        .parse::<usize>()
        .unwrap();
    assert_eq!(length, recorded[0].body.len());
}
