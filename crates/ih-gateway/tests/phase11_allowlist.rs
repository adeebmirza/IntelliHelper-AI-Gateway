//! The project allowlist decides who may call, from the snapshot, with no
//! extra hop. An untrusted peer is checked whatever `X-Forwarded-For` says,
//! and the header never reaches the upstream.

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
const PLAIN: &str = r#"{"model":"fixture-model","messages":[{"role":"user","content":"hi"}]}"#;

struct Stack {
    public: SocketAddr,
    mock: Arc<Mock>,
    token: String,
}

async fn boot(allowlist: &[&str]) -> Stack {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = listener.local_addr().unwrap();
    let mock = Arc::new(Mock::new());
    let mock_task = Arc::clone(&mock);
    let script = Script::Bytes {
        status: 200,
        body: Bytes::from_static(
            b"{\"id\":\"chatcmpl-fixture\",\"choices\":[{\"message\":{\"content\":\"hi\"}}]}",
        ),
    };
    tokio::spawn(async move {
        serve(listener, script, mock_task).await;
    });
    let (body, token) = snapshot(&mock_addr.to_string(), allowlist);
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

fn snapshot(mock: &str, allowlist: &[&str]) -> (String, String) {
    let id = [0x11u8; 16];
    let secret = [0x22u8; 32];
    let token = format!("ihk_test_{}_{}", base32(&id), base32(&secret));
    let allowlist = allowlist
        .iter()
        .map(|entry| format!("\"{entry}\""))
        .collect::<Vec<_>>()
        .join(",");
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
  "limits": [],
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
    let dir = std::env::temp_dir().join(format!("ih-allow-{}-{n}", std::process::id()));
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
    let dir = std::env::temp_dir().join(format!("ih-allow-key-{}-{n}", std::process::id()));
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
    token: &str,
    body: Option<&str>,
    forwarded_for: Option<&str>,
) -> (u16, Vec<u8>) {
    let mut request = format!(
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n"
    );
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

fn upstream_head(mock: &Mock) -> String {
    let requests = mock.requests.lock().unwrap();
    requests.last().expect("an upstream request").head.clone()
}

/// One test: `IH_TRUSTED_PROXY_CIDRS` is process-wide and each stack reads it
/// when it prepares its state.
#[tokio::test]
async fn the_project_allowlist_decides_who_may_call() {
    std::env::remove_var("IH_TRUSTED_PROXY_CIDRS");
    let untrusted = boot(&["203.0.113.0/24"]).await;

    let (status, body) = send(
        untrusted.public,
        "POST",
        "/v1/chat/completions",
        &untrusted.token,
        Some(PLAIN),
        Some("203.0.113.10"),
    )
    .await;
    assert_eq!(
        status, 403,
        "a spoofed header does not move an untrusted peer"
    );
    let text = String::from_utf8(body).unwrap();
    assert!(text.contains("ip_not_allowed"), "{text}");
    assert!(
        untrusted.mock.requests.lock().unwrap().is_empty(),
        "a denied request makes no upstream hop"
    );

    let (status, _) = send(
        untrusted.public,
        "GET",
        "/v1/models",
        &untrusted.token,
        None,
        Some("203.0.113.10"),
    )
    .await;
    assert_eq!(status, 403, "the model list is behind the same allowlist");

    let (status, _) = send(
        untrusted.public,
        "POST",
        "/v1/chat/completions",
        &untrusted.token,
        Some(PLAIN),
        None,
    )
    .await;
    assert_eq!(status, 403);

    let open = boot(&[]).await;
    let (status, _) = send(
        open.public,
        "POST",
        "/v1/chat/completions",
        &open.token,
        Some(PLAIN),
        Some("203.0.113.10"),
    )
    .await;
    assert_eq!(status, 200, "an empty allowlist allows every address");
    assert!(!upstream_head(&open.mock)
        .to_ascii_lowercase()
        .contains("x-forwarded-for"));

    std::env::set_var("IH_TRUSTED_PROXY_CIDRS", "127.0.0.0/8, 10.0.0.0/8");
    let trusted = boot(&["203.0.113.0/24"]).await;

    let (status, _) = send(
        trusted.public,
        "POST",
        "/v1/chat/completions",
        &trusted.token,
        Some(PLAIN),
        Some("203.0.113.10"),
    )
    .await;
    assert_eq!(
        status, 200,
        "a trusted peer reports the address it appended"
    );
    let head = upstream_head(&trusted.mock);
    assert!(
        !head.to_ascii_lowercase().contains("x-forwarded-for"),
        "the upstream hop never carries the header: {head}"
    );

    let (status, _) = send(
        trusted.public,
        "POST",
        "/v1/chat/completions",
        &trusted.token,
        Some(PLAIN),
        Some("198.51.100.7"),
    )
    .await;
    assert_eq!(status, 403, "an address outside the allowlist is denied");

    let (status, _) = send(
        trusted.public,
        "POST",
        "/v1/chat/completions",
        &trusted.token,
        Some(PLAIN),
        Some("203.0.113.10, 10.0.0.5"),
    )
    .await;
    assert_eq!(status, 200, "trusted hops are skipped from the right");

    let (status, _) = send(
        trusted.public,
        "POST",
        "/v1/chat/completions",
        &trusted.token,
        Some(PLAIN),
        Some("203.0.113.10, 198.51.100.7"),
    )
    .await;
    assert_eq!(status, 403, "the rightmost untrusted hop is the client");

    let (status, _) = send(
        trusted.public,
        "POST",
        "/v1/chat/completions",
        &trusted.token,
        Some(PLAIN),
        None,
    )
    .await;
    assert_eq!(status, 403, "a trusted peer with no header fails closed");

    assert_eq!(
        trusted.mock.requests.lock().unwrap().len(),
        2,
        "only the allowed requests reached the upstream"
    );
    std::env::remove_var("IH_TRUSTED_PROXY_CIDRS");
}
