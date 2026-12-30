//! The reserved modality paths. The kernel runs before the 501: a missing key
//! is 401 and never charges the bucket, an address outside the project
//! allowlist is 403, a zero-RPM key is 429, and only then does the path answer
//! 501. No adapter `prepare` runs, so no upstream is contacted.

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

const ORG: &str = "00000000-0000-0000-0000-000000000001";
const TEAM: &str = "00000000-0000-0000-0000-000000000002";
const PROJECT: &str = "00000000-0000-0000-0000-000000000003";
const CREDENTIAL: &str = "00000000-0000-0000-0000-000000000004";
const DEPLOYMENT: &str = "00000000-0000-0000-0000-000000000005";
const OCR_BODY: &str = r#"{"image":"aGVsbG8="}"#;

struct Stack {
    public: SocketAddr,
    mock: Arc<Mock>,
    token: String,
}

async fn boot(allowlist: &[&str], rpm: Option<u64>) -> Stack {
    std::env::remove_var("IH_REDIS_URL");
    std::env::remove_var("IH_REPLICA_COUNT");
    std::env::remove_var("IH_TRUSTED_PROXY_CIDRS");

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = listener.local_addr().unwrap();
    let mock = Arc::new(Mock::new());
    let mock_task = Arc::clone(&mock);
    let script = Script::Bytes {
        status: 200,
        body: Bytes::from_static(b"{\"id\":\"chatcmpl-fixture\"}"),
    };
    tokio::spawn(async move {
        serve(listener, script, mock_task).await;
    });
    let (body, token) = snapshot(&mock_addr.to_string(), allowlist, rpm);
    let path = write_file(&body);
    let config = Config::dev_file(master_key(), &path).unwrap();
    let state = ih_gateway::prepare(config).unwrap();
    let public = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let public_addr = public.local_addr().unwrap();
    let admin = TcpListener::bind("127.0.0.1:0").await.unwrap();
    tokio::spawn(async move {
        let _ = ih_gateway::serve_state(public, admin, state).await;
    });
    Stack {
        public: public_addr,
        mock,
        token,
    }
}

fn snapshot(mock: &str, allowlist: &[&str], rpm: Option<u64>) -> (String, String) {
    let id = [0x11u8; 16];
    let secret = [0x22u8; 32];
    let token = format!("ihk_test_{}_{}", base32(&id), base32(&secret));
    let allowlist = allowlist
        .iter()
        .map(|entry| format!("\"{entry}\""))
        .collect::<Vec<_>>()
        .join(",");
    let limits = match rpm {
        Some(rpm) => format!(
            r#"[{{"scope_type": "project", "scope_id": "{PROJECT}", "rpm": {rpm}, "tpm": null, "budget_day_micro_usd": null, "budget_month_micro_usd": null, "max_concurrent": null}}]"#
        ),
        None => "[]".to_string(),
    };
    let body = format!(
        r#"{{
  "schema_major": 1,
  "schema_minor": 0,
  "revision": 1,
  "compiled_at": "2026-12-16T00:00:00Z",
  "organizations": [{{"id": "{ORG}", "request_body_retention": "off"}}],
  "teams": [{{"id": "{TEAM}", "org_id": "{ORG}"}}],
  "projects": [{{"id": "{PROJECT}", "org_id": "{ORG}", "team_id": "{TEAM}", "environment": "development", "ip_allowlist": [{allowlist}]}}],
  "keys": [{{
    "key_id_b64": "{key_id}",
    "org_id": "{ORG}",
    "team_id": "{TEAM}",
    "project_id": "{PROJECT}",
    "project_ids": ["{PROJECT}"],
    "prefix": "ihk_test_",
    "secret_hash_b64": "{secret_hash}",
    "model_allowlist": null,
    "expires_at": null
  }}],
  "credentials": [{{
    "id": "{CREDENTIAL}",
    "org_id": "{ORG}",
    "provider": "openai_compatible",
    "base_url": "http://{mock}/v1",
    "server_name": "127.0.0.1",
    "pinned_addr": "{mock}",
    "secret": "upstream-key",
    "anthropic_version_default": null
  }}],
  "deployments": [{{
    "id": "{DEPLOYMENT}",
    "org_id": "{ORG}",
    "credential_id": "{CREDENTIAL}",
    "provider_model": "fixture-model",
    "capability": "text.chat",
    "family": "openai"
  }}],
  "routes": [{{
    "project_id": "{PROJECT}",
    "public_model": "fixture-model",
    "capability": "text.chat",
    "strategy": "priority",
    "max_attempts": 1,
    "per_try_timeout_ms": 5000,
    "total_timeout_ms": 10000,
    "targets": [{{"position": 0, "deployment_id": "{DEPLOYMENT}", "weight": 1}}]
  }}],
  "limits": {limits},
  "prices": []
}}"#,
        key_id = ih_core::key_id_b64(&id),
        secret_hash = ih_core::secret_hash_b64(&secret),
    );
    (body, token)
}

fn base32(bytes: &[u8]) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let mut out = String::new();
    let mut bits = 0u32;
    let mut buffer = 0u32;
    for byte in bytes {
        buffer = (buffer << 8) | u32::from(*byte);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(ALPHABET[((buffer >> bits) & 0x1f) as usize] as char);
            buffer &= (1 << bits) - 1;
        }
    }
    if bits > 0 {
        out.push(ALPHABET[((buffer << (5 - bits)) & 0x1f) as usize] as char);
    }
    out
}

fn write_file(body: &str) -> PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("ih-reserved-{}-{n}", std::process::id()));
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
    let dir = std::env::temp_dir().join(format!("ih-reserved-key-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("key");
    let encoded = base64::engine::general_purpose::STANDARD.encode([0x51; 32]);
    std::fs::write(&path, encoded).unwrap();
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o600);
    std::fs::set_permissions(&path, perms).unwrap();
    load_master_key(&path).unwrap()
}

async fn send(
    addr: SocketAddr,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<&str>,
    forwarded_for: Option<&str>,
) -> (u16, Vec<u8>) {
    let mut request =
        format!("{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n");
    if let Some(token) = token {
        request.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    if let Some(value) = forwarded_for {
        request.push_str(&format!("X-Forwarded-For: {value}\r\n"));
    }
    let body = body.unwrap_or("");
    if !body.is_empty() {
        request.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            body.len()
        ));
    }
    request.push_str("\r\n");
    let mut stream = TcpStream::connect(addr).await.unwrap();
    stream.write_all(request.as_bytes()).await.unwrap();
    stream.write_all(body.as_bytes()).await.unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.unwrap();
    let head_end = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .unwrap();
    let head = String::from_utf8_lossy(&raw[..head_end]).into_owned();
    let status: u16 = head.split_whitespace().nth(1).unwrap().parse().unwrap();
    (status, raw[head_end + 4..].to_vec())
}

fn text(body: Vec<u8>) -> String {
    String::from_utf8(body).unwrap()
}

#[tokio::test]
async fn a_missing_key_is_401_and_never_charges_the_bucket() {
    let stack = boot(&[], Some(1)).await;

    let (status, body) = send(stack.public, "POST", "/v1/ocr", None, Some(OCR_BODY), None).await;
    assert_eq!(status, 401, "a missing key is refused before the handler");
    assert_eq!(
        text(body),
        r#"{"error":{"code":"invalid_api_key","message":"invalid api key"}}"#
    );

    let (status, body) = send(
        stack.public,
        "POST",
        "/v1/ocr",
        Some(&stack.token),
        Some(OCR_BODY),
        None,
    )
    .await;
    assert_eq!(status, 501, "the bucket still holds its one admit");
    assert!(text(body).contains("not_implemented"));

    let mut limited = false;
    for _ in 0..3 {
        let (status, body) = send(
            stack.public,
            "POST",
            "/v1/ocr",
            Some(&stack.token),
            Some(OCR_BODY),
            None,
        )
        .await;
        if status == 429 {
            limited = true;
            assert!(text(body).contains("rate_limit_exceeded"));
            break;
        }
    }
    assert!(limited, "the authorized call did charge the bucket");
    assert!(
        stack.mock.requests.lock().unwrap().is_empty(),
        "no reserved path reaches an upstream"
    );
}

#[tokio::test]
async fn a_zero_rpm_bucket_answers_429_not_501() {
    let stack = boot(&[], Some(0)).await;

    let (status, body) = send(
        stack.public,
        "POST",
        "/v1/ocr",
        Some(&stack.token),
        Some(OCR_BODY),
        None,
    )
    .await;
    let body = text(body);
    assert_eq!(status, 429, "{body}");
    assert!(body.contains("rate_limit_exceeded"), "{body}");
    assert!(!body.contains("not_implemented"), "{body}");
    assert!(stack.mock.requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn the_project_allowlist_answers_403_before_the_501() {
    let stack = boot(&["203.0.113.0/24"], None).await;

    let (status, body) = send(
        stack.public,
        "POST",
        "/v1/ocr",
        Some(&stack.token),
        Some(OCR_BODY),
        None,
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(
        text(body),
        r#"{"error":{"code":"ip_not_allowed","message":"ip not allowed"}}"#
    );

    let (status, _) = send(
        stack.public,
        "POST",
        "/v1/ocr",
        Some(&stack.token),
        Some(OCR_BODY),
        Some("203.0.113.10"),
    )
    .await;
    assert_eq!(status, 403, "an untrusted peer cannot spoof the header");
    assert!(stack.mock.requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn every_reserved_path_answers_501_in_its_own_shape() {
    let stack = boot(&[], None).await;
    let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../contracts/fixtures");

    let (status, body) = send(
        stack.public,
        "POST",
        "/v1/ocr",
        Some(&stack.token),
        Some(OCR_BODY),
        None,
    )
    .await;
    assert_eq!(status, 501);
    let fixture = std::fs::read_to_string(format!("{root}/neutral/not_implemented.json")).unwrap();
    let expected: serde_json::Value = serde_json::from_str(&fixture).unwrap();
    let actual: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(actual, expected);

    for (method, path) in [
        ("POST", "/v1/images/generations"),
        ("POST", "/v1/images/edits"),
        ("POST", "/v1/images/variations"),
        ("POST", "/v1/audio/transcriptions"),
        ("POST", "/v1/audio/speech"),
        ("POST", "/v1/videos"),
        ("GET", "/v1/videos/job-1"),
    ] {
        let (status, body) = send(stack.public, method, path, Some(&stack.token), None, None).await;
        let body = text(body);
        assert_eq!(status, 501, "{method} {path}: {body}");
        assert!(body.contains(r#""code":"not_implemented""#), "{body}");
    }

    for path in ["/v1/messages/batches", "/v1/messages/batches/job-1"] {
        let (status, body) = send(stack.public, "POST", path, Some(&stack.token), None, None).await;
        assert_eq!(status, 501, "{path}");
        assert_eq!(
            text(body),
            r#"{"type":"error","error":{"type":"not_implemented_error","message":"not implemented"}}"#
        );
    }

    for (method, path) in [
        ("GET", "/v1/ocr"),
        ("POST", "/v1/videos/job-1"),
        ("GET", "/v1/videos/a/b"),
    ] {
        let (status, _) = send(stack.public, method, path, Some(&stack.token), None, None).await;
        assert_eq!(status, 404, "{method} {path} is not reserved");
    }

    assert!(
        stack.mock.requests.lock().unwrap().is_empty(),
        "no reserved path reaches an upstream"
    );
}
