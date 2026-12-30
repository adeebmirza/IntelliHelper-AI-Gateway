//! A streamed response is metered. The upstream request asks for usage when
//! the client did not, and the tee reads what the provider sent.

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

const ORG: &str = "00000000-0000-0000-0000-000000000001";
const TEAM: &str = "00000000-0000-0000-0000-000000000002";
const PROJECT: &str = "00000000-0000-0000-0000-000000000003";
const CREDENTIAL: &str = "00000000-0000-0000-0000-000000000004";
const DEPLOYMENT: &str = "00000000-0000-0000-0000-000000000005";
const STREAM: &str =
    r#"{"model":"fixture-model","stream":true,"messages":[{"role":"user","content":"hi"}]}"#;
const PLAIN: &str = r#"{"model":"fixture-model","messages":[{"role":"user","content":"hi"}]}"#;

struct Stack {
    public: SocketAddr,
    admin: SocketAddr,
    mock: Arc<Mock>,
    token: String,
}

async fn boot(script: Script) -> Stack {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = listener.local_addr().unwrap();
    let mock = Arc::new(Mock::new());
    let mock_task = Arc::clone(&mock);
    tokio::spawn(async move {
        serve(listener, script, mock_task).await;
    });
    let (body, token) = snapshot(&mock_addr.to_string());
    let path = write_file(&body);
    let config = Config::dev_file(master_key(), &path).unwrap();
    let state = ih_gateway::prepare(config).unwrap();
    let public = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let public_addr = public.local_addr().unwrap();
    let admin = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let admin_addr = admin.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = ih_gateway::serve_state(public, admin, state).await;
    });
    Stack {
        public: public_addr,
        admin: admin_addr,
        mock,
        token,
    }
}

fn snapshot(mock: &str) -> (String, String) {
    let id = [0x11u8; 16];
    let secret = [0x22u8; 32];
    let token = format!("ihk_test_{}_{}", base32(&id), base32(&secret));
    let body = format!(
        r#"{{
  "schema_major": 1,
  "schema_minor": 0,
  "revision": 1,
  "compiled_at": "2026-12-16T00:00:00Z",
  "organizations": [{{"id": "{ORG}", "request_body_retention": "off"}}],
  "teams": [{{"id": "{TEAM}", "org_id": "{ORG}"}}],
  "projects": [{{"id": "{PROJECT}", "org_id": "{ORG}", "team_id": "{TEAM}", "environment": "development", "ip_allowlist": []}}],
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
    let dir = std::env::temp_dir().join(format!("ih-stream-{}-{n}", std::process::id()));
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
    let dir = std::env::temp_dir().join(format!("ih-stream-key-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("key");
    let encoded = base64::engine::general_purpose::STANDARD.encode([0x51; 32]);
    std::fs::write(&path, encoded).unwrap();
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o600);
    std::fs::set_permissions(&path, perms).unwrap();
    load_master_key(&path).unwrap()
}

async fn post(addr: SocketAddr, path: &str, token: &str, body: &str) -> (u16, Vec<u8>) {
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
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
    let body = raw[head_end + 4..].to_vec();
    if head
        .to_ascii_lowercase()
        .contains("transfer-encoding: chunked")
    {
        return (status, dechunk(&body));
    }
    (status, body)
}

fn dechunk(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut rest = raw;
    while let Some(end) = rest.windows(2).position(|window| window == b"\r\n") {
        let size =
            usize::from_str_radix(std::str::from_utf8(&rest[..end]).unwrap().trim(), 16).unwrap();
        rest = &rest[end + 2..];
        if size == 0 {
            break;
        }
        out.extend_from_slice(&rest[..size]);
        rest = &rest[size + 2..];
    }
    out
}

async fn metrics(admin: SocketAddr) -> String {
    let mut stream = TcpStream::connect(admin).await.unwrap();
    stream
        .write_all(b"GET /metrics HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.unwrap();
    let head_end = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .unwrap();
    String::from_utf8_lossy(&raw[head_end + 4..]).into_owned()
}

fn counter(text: &str, name: &str) -> u64 {
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix(name) {
            if rest.starts_with(' ') {
                return rest.trim().parse().unwrap_or(0);
            }
        }
    }
    0
}

async fn wait_for(admin: SocketAddr, want: impl Fn(&str) -> bool) -> String {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let text = metrics(admin).await;
        if want(&text) {
            return text;
        }
        assert!(Instant::now() < deadline, "timed out:\n{text}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn upstream_body(mock: &Mock) -> (String, Vec<u8>) {
    let requests = mock.requests.lock().unwrap();
    let recorded = requests.last().expect("an upstream request");
    (recorded.head.clone(), recorded.body.clone())
}

#[tokio::test]
async fn a_stream_asks_upstream_for_usage_and_is_metered_from_the_final_chunk() {
    let first = Bytes::from_static(
        b"data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}],\"usage\":null}\n\n",
    );
    let rest = Bytes::from_static(
        b"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":11,\"completion_tokens\":7}}\n\ndata: [DONE]\n\n",
    );
    let stack = boot(Script::AfterChunk {
        first: first.clone(),
        rest: rest.clone(),
    })
    .await;

    let (status, body) = post(stack.public, "/v1/chat/completions", &stack.token, STREAM).await;
    assert_eq!(status, 200);
    let mut expected = first.to_vec();
    expected.extend_from_slice(&rest);
    assert_eq!(
        body, expected,
        "the client sees every chunk, usage included"
    );

    let (head, upstream) = upstream_body(&stack.mock);
    let upstream = String::from_utf8(upstream).unwrap();
    assert!(
        upstream.contains(r#""stream_options":{"include_usage":true}"#),
        "the upstream request asks for usage: {upstream}"
    );
    let declared = head
        .lines()
        .find_map(|line| {
            line.split_once(':')
                .filter(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                .and_then(|(_, value)| value.trim().parse::<usize>().ok())
        })
        .unwrap();
    assert_eq!(
        declared,
        upstream.len(),
        "content-length matches the spliced body"
    );

    wait_for(stack.admin, |text| {
        text.contains(
            "ih_request_duration_seconds_count{route=\"/v1/chat/completions\",status=\"200\"}",
        )
    })
    .await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let text = metrics(stack.admin).await;
    assert_eq!(counter(&text, "ih_usage_estimated_total"), 0, "{text}");
    assert_eq!(counter(&text, "ih_usage_dropped_total"), 0);
    assert!(text.contains("ih_request_duration_seconds_count"));
}

#[tokio::test]
async fn a_stream_without_a_usage_chunk_meters_the_estimate() {
    let stack = boot(Script::AfterChunk {
        first: Bytes::from_static(b"data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n"),
        rest: Bytes::from_static(b"data: [DONE]\n\n"),
    })
    .await;

    let (status, _) = post(stack.public, "/v1/chat/completions", &stack.token, STREAM).await;
    assert_eq!(status, 200);

    let text = wait_for(stack.admin, |text| {
        counter(text, "ih_usage_estimated_total") == 1
    })
    .await;
    assert_eq!(counter(&text, "ih_usage_dropped_total"), 0);
}

#[tokio::test]
async fn a_body_that_is_not_a_stream_is_metered_and_forwarded_unchanged() {
    let body = Bytes::from_static(
        b"{\"id\":\"chatcmpl-fixture\",\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":4}}",
    );
    let stack = boot(Script::Bytes {
        status: 200,
        body: body.clone(),
    })
    .await;

    let (status, seen) = post(stack.public, "/v1/chat/completions", &stack.token, PLAIN).await;
    assert_eq!(status, 200);
    assert_eq!(seen, body.to_vec());

    let (_, upstream) = upstream_body(&stack.mock);
    assert_eq!(
        String::from_utf8(upstream).unwrap(),
        PLAIN,
        "a request that is not a stream is not spliced"
    );

    wait_for(stack.admin, |text| {
        text.contains(
            "ih_request_duration_seconds_count{route=\"/v1/chat/completions\",status=\"200\"}",
        )
    })
    .await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let text = metrics(stack.admin).await;
    assert_eq!(counter(&text, "ih_usage_estimated_total"), 0, "{text}");
}
