//! Phase 10 item 1. The data-plane socket is the pinned address, never a name.
//!
//! Every credential here carries `server_name = 169.254.169.254`, the link
//! local metadata address, so the name in the snapshot resolves to the
//! metadata endpoint. The socket still goes to `pinned_addr`, the pooled
//! connection is reused, and a later revision reconnects to the pin as well.
//! The control-plane half of the matrix (the Phase 5 reject list) runs in
//! `services/control/tests/test_phase5_unit.py`.

use base64::Engine;
use bytes::Bytes;
use ih_gateway::{
    load_master_key, prepare, serve_state, try_publish_bytes, BootError, Config, State,
};
use ih_mock::{serve, Mock, Script};
use std::net::SocketAddr;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const METADATA: &str = "169.254.169.254";
const BODY: &[u8] = br#"{"model":"fixture-model","messages":[]}"#;

struct Stack {
    public: SocketAddr,
    mock: Arc<Mock>,
    mock_addr: SocketAddr,
    state: Arc<State>,
}

async fn boot(server_name: &str) -> Stack {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = listener.local_addr().unwrap();
    let mock = Arc::new(Mock::new());
    let task = Arc::clone(&mock);
    tokio::spawn(async move {
        serve(
            listener,
            Script::Bytes {
                status: 200,
                body: Bytes::from_static(br#"{"ok":true}"#),
            },
            task,
        )
        .await;
    });
    let path = write_snapshot(
        1,
        &format!("http://{mock_addr}/v1"),
        server_name,
        &mock_addr.to_string(),
    );
    let config = Config::dev_file(master_key(), &path).unwrap();
    let state = prepare(config).unwrap();
    let public = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let public_addr = public.local_addr().unwrap();
    let admin = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let served = Arc::clone(&state);
    tokio::spawn(async move {
        let _ = serve_state(public, admin, served).await;
    });
    Stack {
        public: public_addr,
        mock,
        mock_addr,
        state,
    }
}

fn snapshot_json(revision: u64, base_url: &str, server_name: &str, pinned: &str) -> String {
    format!(
        r#"{{
  "schema_major": 1,
  "schema_minor": 0,
  "revision": {revision},
  "compiled_at": "2026-12-16T00:00:00Z",
  "organizations": [{{"id": "00000000-0000-0000-0000-000000000001", "request_body_retention": "off"}}],
  "teams": [{{"id": "00000000-0000-0000-0000-000000000002", "org_id": "00000000-0000-0000-0000-000000000001"}}],
  "projects": [{{"id": "00000000-0000-0000-0000-000000000003", "org_id": "00000000-0000-0000-0000-000000000001", "team_id": "00000000-0000-0000-0000-000000000002", "environment": "development", "ip_allowlist": []}}],
  "keys": [],
  "credentials": [{{
    "id": "00000000-0000-0000-0000-000000000004",
    "org_id": "00000000-0000-0000-0000-000000000001",
    "provider": "openai_compatible",
    "base_url": "{base_url}",
    "server_name": "{server_name}",
    "pinned_addr": "{pinned}",
    "secret": "upstream-key",
    "anthropic_version_default": "2023-06-01"
  }}],
  "deployments": [{{
    "id": "00000000-0000-0000-0000-000000000005",
    "org_id": "00000000-0000-0000-0000-000000000001",
    "credential_id": "00000000-0000-0000-0000-000000000004",
    "provider_model": "fixture-model",
    "capability": "text.chat",
    "family": "openai"
  }}],
  "routes": [{{
    "project_id": "00000000-0000-0000-0000-000000000003",
    "public_model": "fixture-model",
    "capability": "text.chat",
    "strategy": "priority",
    "max_attempts": 1,
    "per_try_timeout_ms": 30000,
    "total_timeout_ms": 60000,
    "targets": [{{"position": 0, "deployment_id": "00000000-0000-0000-0000-000000000005", "weight": 1}}]
  }}],
  "limits": [],
  "prices": []
}}"#
    )
}

fn write_snapshot(revision: u64, base_url: &str, server_name: &str, pinned: &str) -> PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("ih-p10-ssrf-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("snapshot.json");
    std::fs::write(
        &path,
        snapshot_json(revision, base_url, server_name, pinned),
    )
    .unwrap();
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o600);
    std::fs::set_permissions(&path, perms).unwrap();
    path
}

fn master_key() -> ih_gateway::MasterKey {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("ih-p10-ssrf-key-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("key");
    let encoded = base64::engine::general_purpose::STANDARD.encode([0x46; 32]);
    std::fs::write(&path, encoded).unwrap();
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o600);
    std::fs::set_permissions(&path, perms).unwrap();
    load_master_key(&path).unwrap()
}

async fn post(addr: SocketAddr, path: &str, body: &[u8]) -> (u16, Vec<u8>) {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let head = format!(
        "POST {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).await.unwrap();
    stream.write_all(body).await.unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.unwrap();
    let end = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .expect("response headers")
        + 4;
    let head = String::from_utf8_lossy(&raw[..end]).into_owned();
    let status: u16 = head.split_whitespace().nth(1).unwrap().parse().unwrap();
    (status, raw[end..].to_vec())
}

#[tokio::test]
async fn a_pooled_connection_never_follows_a_name_that_resolves_to_the_metadata_address() {
    let stack = boot(METADATA).await;
    for _ in 0..3 {
        let (status, _) = post(stack.public, "/v1/chat/completions", BODY).await;
        assert_eq!(status, 200);
    }
    assert_eq!(
        stack.mock.connection_count(),
        1,
        "the pooled socket must be reused, not re-dialed"
    );
    let recorded = stack.mock.requests.lock().unwrap();
    assert_eq!(recorded.len(), 3);
    let head = recorded[0].head.to_ascii_lowercase();
    assert!(
        head.contains(&format!("host: {METADATA}")),
        "the credential name reached the upstream as a header only: {head}"
    );
    assert!(
        head.contains("authorization: bearer upstream-key"),
        "{head}"
    );
    assert_eq!(stack.state.current_revision(), 1);
}

#[tokio::test]
async fn a_later_revision_still_dials_the_pin_and_not_the_metadata_address() {
    let stack = boot(METADATA).await;
    let (status, _) = post(stack.public, "/v1/chat/completions", BODY).await;
    assert_eq!(status, 200);
    assert_eq!(stack.mock.connection_count(), 1);

    // The name still resolves to the metadata address. Only the pin is used.
    let newer = snapshot_json(
        2,
        &format!("http://{}/v1", stack.mock_addr),
        METADATA,
        &stack.mock_addr.to_string(),
    );
    try_publish_bytes(&stack.state, newer.as_bytes()).unwrap();
    assert_eq!(stack.state.current_revision(), 2);

    for _ in 0..2 {
        let (status, _) = post(stack.public, "/v1/chat/completions", BODY).await;
        assert_eq!(status, 200);
    }
    assert_eq!(
        stack.mock.connection_count(),
        1,
        "an unchanged pin keeps the warm pool, which already dialed the pin"
    );
    let recorded = stack.mock.requests.lock().unwrap();
    let head = recorded.last().unwrap().head.to_ascii_lowercase();
    let host = head.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        (name == "host").then(|| value.trim().to_string())
    });
    let host = host.expect("host header");
    let (name, port) = host.split_once(':').unwrap_or((host.as_str(), ""));
    assert_eq!(name, METADATA.to_ascii_lowercase());
    assert!(port.parse::<u16>().is_ok(), "host header: {host}");
}

#[test]
fn a_snapshot_that_pins_the_metadata_address_over_plaintext_refuses_to_boot() {
    let path = write_snapshot(
        1,
        "http://169.254.169.254/v1",
        METADATA,
        "169.254.169.254:80",
    );
    let config = Config::dev_file(master_key(), &path).unwrap();
    assert!(
        matches!(prepare(config), Err(BootError::UpstreamUrl(_))),
        "a plaintext credential pinned to the metadata address must not load"
    );
}
