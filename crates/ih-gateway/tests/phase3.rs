//! Phase 3. A plaintext snapshot file is the only config. No Python process.

use base64::Engine;
use bytes::Bytes;
use ih_gateway::{load_master_key, Config};
use ih_mock::{serve, Mock, Script};
use std::net::SocketAddr;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const TOKEN: &str =
    "ihk_test_CEIRCEIRCEIRCEIRCEIRCEIRCE_EIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRA";
const WRONG: &str =
    "ihk_test_CEIRCEIRCEIRCEIRCEIRCEIRCE_EIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRQ";
const UNKNOWN: &str =
    "ihk_test_GMZTGMZTGMZTGMZTGMZTGMZTGM_EIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRA";
const ADMIN: &str =
    "ihk_admin_CEIRCEIRCEIRCEIRCEIRCEIRCE_EIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRA";
const EXPIRED: &str =
    "ihk_test_IRCEIRCEIRCEIRCEIRCEIRCEIQ_EIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRA";

const OPENAI_401: &[u8] = br#"{"error":{"message":"invalid api key","type":"invalid_request_error","param":null,"code":"invalid_api_key"}}"#;
const ANTHROPIC_401: &[u8] =
    br#"{"type":"error","error":{"type":"authentication_error","message":"invalid api key"}}"#;
const OPENAI_403: &[u8] = br#"{"error":{"message":"model not allowed","type":"invalid_request_error","param":"model","code":"model_not_allowed"}}"#;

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
    let path = write_snapshot(mock_addr);
    let config = Config::dev_file(master_key(), &path).unwrap();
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

fn write_snapshot(mock_addr: SocketAddr) -> PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("ih-p3-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("snapshot.json");
    let body = format!(
        r#"{{
  "schema_major": 1,
  "schema_minor": 0,
  "revision": 1,
  "compiled_at": "2026-12-16T00:00:00Z",
  "organizations": [{{"id": "00000000-0000-0000-0000-000000000001", "request_body_retention": "off"}}],
  "teams": [{{"id": "00000000-0000-0000-0000-000000000002", "org_id": "00000000-0000-0000-0000-000000000001"}}],
  "projects": [{{"id": "00000000-0000-0000-0000-000000000003", "org_id": "00000000-0000-0000-0000-000000000001", "team_id": "00000000-0000-0000-0000-000000000002", "environment": "development", "ip_allowlist": []}}],
  "keys": [
    {{
      "key_id_b64": "EREREREREREREREREREREQ==",
      "org_id": "00000000-0000-0000-0000-000000000001",
      "team_id": "00000000-0000-0000-0000-000000000002",
      "project_id": "00000000-0000-0000-0000-000000000003",
      "project_ids": ["00000000-0000-0000-0000-000000000003"],
      "prefix": "ihk_test_",
      "secret_hash_b64": "n3LqDPSVNuPGbHh/cFGG35pDeAg3U66VNtZbOtf83cQ=",
      "model_allowlist": ["fixture-model"],
      "expires_at": null
    }},
    {{
      "key_id_b64": "RERERERERERERERERERERA==",
      "org_id": "00000000-0000-0000-0000-000000000001",
      "team_id": "00000000-0000-0000-0000-000000000002",
      "project_id": "00000000-0000-0000-0000-000000000003",
      "project_ids": ["00000000-0000-0000-0000-000000000003"],
      "prefix": "ihk_test_",
      "secret_hash_b64": "n3LqDPSVNuPGbHh/cFGG35pDeAg3U66VNtZbOtf83cQ=",
      "model_allowlist": ["fixture-model"],
      "expires_at": "2000-01-01T00:00:00Z"
    }}
  ],
  "credentials": [
    {{
      "id": "00000000-0000-0000-0000-000000000004",
      "org_id": "00000000-0000-0000-0000-000000000001",
      "provider": "openai_compatible",
      "base_url": "http://{mock_addr}/v1",
      "server_name": "127.0.0.1",
      "pinned_addr": "{mock_addr}",
      "secret": "upstream-key",
      "anthropic_version_default": "2023-06-01"
    }},
    {{
      "id": "00000000-0000-0000-0000-000000000006",
      "org_id": "00000000-0000-0000-0000-000000000001",
      "provider": "anthropic_compatible",
      "base_url": "http://{mock_addr}/v1",
      "server_name": "127.0.0.1",
      "pinned_addr": "{mock_addr}",
      "secret": "upstream-key",
      "anthropic_version_default": "2023-06-01"
    }}
  ],
  "deployments": [
    {{
      "id": "00000000-0000-0000-0000-000000000005",
      "org_id": "00000000-0000-0000-0000-000000000001",
      "credential_id": "00000000-0000-0000-0000-000000000004",
      "provider_model": "fixture-model",
      "capability": "text.chat",
      "family": "openai"
    }},
    {{
      "id": "00000000-0000-0000-0000-000000000007",
      "org_id": "00000000-0000-0000-0000-000000000001",
      "credential_id": "00000000-0000-0000-0000-000000000006",
      "provider_model": "fixture-model",
      "capability": "text.chat",
      "family": "anthropic"
    }},
    {{
      "id": "00000000-0000-0000-0000-000000000008",
      "org_id": "00000000-0000-0000-0000-000000000001",
      "credential_id": "00000000-0000-0000-0000-000000000004",
      "provider_model": "fixture-model",
      "capability": "text.embeddings",
      "family": "openai"
    }}
  ],
  "routes": [
    {{
      "project_id": "00000000-0000-0000-0000-000000000003",
      "public_model": "fixture-model",
      "capability": "text.chat",
      "strategy": "priority",
      "max_attempts": 1,
      "per_try_timeout_ms": 30000,
      "total_timeout_ms": 60000,
      "targets": [{{"position": 0, "deployment_id": "00000000-0000-0000-0000-000000000005", "weight": 1}}]
    }},
    {{
      "project_id": "00000000-0000-0000-0000-000000000003",
      "public_model": "fixture-model",
      "capability": "text.chat",
      "strategy": "priority",
      "max_attempts": 1,
      "per_try_timeout_ms": 30000,
      "total_timeout_ms": 60000,
      "targets": [{{"position": 0, "deployment_id": "00000000-0000-0000-0000-000000000007", "weight": 1}}]
    }},
    {{
      "project_id": "00000000-0000-0000-0000-000000000003",
      "public_model": "fixture-model",
      "capability": "text.embeddings",
      "strategy": "priority",
      "max_attempts": 1,
      "per_try_timeout_ms": 30000,
      "total_timeout_ms": 60000,
      "targets": [{{"position": 0, "deployment_id": "00000000-0000-0000-0000-000000000008", "weight": 1}}]
    }},
    {{
      "project_id": "00000000-0000-0000-0000-000000000003",
      "public_model": "other-model",
      "capability": "text.embeddings",
      "strategy": "priority",
      "max_attempts": 1,
      "per_try_timeout_ms": 30000,
      "total_timeout_ms": 60000,
      "targets": [{{"position": 0, "deployment_id": "00000000-0000-0000-0000-000000000008", "weight": 1}}]
    }}
  ],
  "limits": [],
  "prices": []
}}"#
    );
    std::fs::write(&path, body).unwrap();
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o600);
    std::fs::set_permissions(&path, perms).unwrap();
    path
}

fn master_key() -> ih_gateway::MasterKey {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("ih-p3-key-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("key");
    let encoded = base64::engine::general_purpose::STANDARD.encode([0x46; 32]);
    std::fs::write(&path, encoded).unwrap();
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o600);
    std::fs::set_permissions(&path, perms).unwrap();
    load_master_key(&path).unwrap()
}

fn fixture(family: &str, name: &str) -> Vec<u8> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../contracts/fixtures")
        .join(family)
        .join(name);
    std::fs::read(path).unwrap()
}

fn auth(token: &str) -> String {
    format!("Bearer {token}")
}

async fn exchange(
    addr: SocketAddr,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: &[u8],
) -> (u16, Vec<u8>) {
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
    let (status, _, body) = read_response(&mut stream).await;
    (status, body)
}

async fn read_response(stream: &mut TcpStream) -> (u16, Vec<(String, String)>, Vec<u8>) {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 8192];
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
        return (status, headers, read_chunked(stream, &mut raw).await);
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
async fn file_serves_chat_messages_embeddings_and_the_filtered_list() {
    let embeddings = fixture("openai", "embeddings.json");
    let stack = boot(Script::Bytes {
        status: 200,
        body: Bytes::from(embeddings.clone()),
    })
    .await;
    let bearer = auth(TOKEN);
    let (status, got) = exchange(
        stack.public,
        "POST",
        "/v1/embeddings",
        &[("authorization", &bearer)],
        br#"{"model":"fixture-model","input":"hi"}"#,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(got, embeddings);
    {
        let recorded = stack.mock.requests.lock().unwrap();
        assert_eq!(
            recorded[0].body,
            br#"{"model":"fixture-model","input":"hi"}"#
        );
        let head = recorded[0].head.to_ascii_lowercase();
        assert!(head.contains("post /v1/embeddings "));
        assert!(head.contains("authorization: bearer upstream-key"));
        assert!(!head.contains("ihk_test_"));
    }

    let (status, got) = exchange(
        stack.public,
        "GET",
        "/v1/models",
        &[("authorization", &bearer)],
        b"",
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(got, fixture("openai", "models_list.json"));

    let (status, got) = exchange(
        stack.public,
        "GET",
        "/v1/models",
        &[
            ("authorization", &bearer),
            ("anthropic-version", "2023-06-01"),
        ],
        b"",
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(got, fixture("anthropic", "models_list.json"));

    let (status, got) = exchange(
        stack.public,
        "GET",
        "/v1/models/other-model",
        &[("x-api-key", TOKEN)],
        b"",
    )
    .await;
    assert_eq!(status, 404);
    let text = String::from_utf8(got).unwrap();
    assert!(text.contains("\"code\":\"model_not_found\""));

    let (status, body) = exchange(
        stack.public,
        "POST",
        "/v1/embeddings",
        &[("authorization", &bearer)],
        br#"{"model":"other-model","input":"hi"}"#,
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(body, OPENAI_403);
    assert_eq!(stack.mock.connection_count(), 1);

    let chat = fixture("openai", "chat_non_stream.json");
    let stack = boot(Script::Bytes {
        status: 200,
        body: Bytes::from(chat.clone()),
    })
    .await;
    let (status, got) = exchange(
        stack.public,
        "POST",
        "/v1/chat/completions",
        &[("authorization", &bearer)],
        br#"{"model":"fixture-model","messages":[]}"#,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(got, chat);

    let messages = fixture("anthropic", "messages_non_stream.json");
    let stack = boot(Script::Bytes {
        status: 200,
        body: Bytes::from(messages.clone()),
    })
    .await;
    let (status, got) = exchange(
        stack.public,
        "POST",
        "/v1/messages",
        &[("x-api-key", TOKEN)],
        br#"{"model":"fixture-model","max_tokens":16,"messages":[]}"#,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(got, messages);
    let head = stack.mock.requests.lock().unwrap()[0]
        .head
        .to_ascii_lowercase();
    assert!(head.contains("post /v1/messages "));
    assert!(head.contains("x-api-key: upstream-key"));
    assert!(head.contains("anthropic-version: 2023-06-01"));
    assert!(!head.contains("ihk_test_"));
}

#[tokio::test]
async fn wrong_and_unknown_keys_share_one_body() {
    let stack = boot(Script::Bytes {
        status: 200,
        body: Bytes::from_static(b"{}"),
    })
    .await;
    let (wrong_status, wrong) = exchange(
        stack.public,
        "POST",
        "/v1/chat/completions",
        &[("authorization", &auth(WRONG))],
        br#"{"model":"fixture-model"}"#,
    )
    .await;
    let (unknown_status, unknown) = exchange(
        stack.public,
        "POST",
        "/v1/embeddings",
        &[("x-api-key", UNKNOWN)],
        br#"{"model":"fixture-model"}"#,
    )
    .await;
    assert_eq!(wrong_status, 401);
    assert_eq!(unknown_status, 401);
    assert_eq!(wrong, unknown);
    assert_eq!(wrong, OPENAI_401);

    let (wrong_status, wrong) = exchange(
        stack.public,
        "GET",
        "/v1/models",
        &[
            ("authorization", &auth(WRONG)),
            ("anthropic-version", "2023-06-01"),
        ],
        b"",
    )
    .await;
    let (unknown_status, unknown) = exchange(
        stack.public,
        "GET",
        "/v1/models/fixture-model",
        &[("x-api-key", UNKNOWN), ("anthropic-version", "2023-06-01")],
        b"",
    )
    .await;
    assert_eq!(wrong_status, 401);
    assert_eq!(unknown_status, 401);
    assert_eq!(wrong, unknown);
    assert_eq!(wrong, ANTHROPIC_401);
    assert_eq!(stack.mock.connection_count(), 0);
}

#[tokio::test]
async fn expired_and_admin_keys_are_rejected() {
    let stack = boot(Script::Bytes {
        status: 200,
        body: Bytes::from_static(b"{}"),
    })
    .await;
    let (status, body) = exchange(
        stack.public,
        "POST",
        "/v1/chat/completions",
        &[("authorization", &auth(EXPIRED))],
        br#"{"model":"fixture-model"}"#,
    )
    .await;
    assert_eq!(status, 401);
    assert_eq!(body, OPENAI_401);
    let (status, body) = exchange(
        stack.public,
        "POST",
        "/v1/messages",
        &[("x-api-key", ADMIN)],
        br#"{"model":"fixture-model","max_tokens":1,"messages":[]}"#,
    )
    .await;
    assert_eq!(status, 401);
    let text = String::from_utf8(body).unwrap();
    assert!(text.contains("authentication_error"));
    assert!(!text.contains("\"code\""));
    assert_eq!(stack.mock.connection_count(), 0);
}

#[tokio::test]
async fn embeddings_cap_is_eight_mib_and_chat_stays_at_two() {
    let stack = boot(Script::Bytes {
        status: 200,
        body: Bytes::from_static(b"{}\n"),
    })
    .await;
    let bearer = auth(TOKEN);
    let mut body = Vec::from(&br#"{"model":"fixture-model","input":""#[..]);
    let target = 2 * 1024 * 1024 + 64;
    body.resize(target - 2, b'a');
    body.extend_from_slice(br#""}"#);
    assert!(body.len() > 2 * 1024 * 1024);
    assert!(body.len() < 8 * 1024 * 1024);
    let (status, _) = exchange(
        stack.public,
        "POST",
        "/v1/embeddings",
        &[("authorization", &bearer)],
        &body,
    )
    .await;
    assert_eq!(status, 200);

    let (status, too_big) = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        exchange(
            stack.public,
            "POST",
            "/v1/embeddings",
            &[("authorization", &bearer), ("content-length", "8388609")],
            b"",
        ),
    )
    .await
    .expect("413 before the embeddings body is read");
    assert_eq!(status, 413);
    assert!(too_big
        .windows(17)
        .any(|window| window == b"request_too_large"));

    let (status, _) = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        exchange(
            stack.public,
            "POST",
            "/v1/chat/completions",
            &[("authorization", &bearer), ("content-length", "2097153")],
            b"",
        ),
    )
    .await
    .expect("413 before the chat body is read");
    assert_eq!(status, 413);
}
