//! Phase 10 item 4. No plaintext provider secret in the sealed bytes, the
//! gateway log output, a forced panic string, or a `/metrics` scrape.
//!
//! The decrypted snapshot JSON is allowed to carry the secret. Everything
//! else in this file asserts it does not.

use base64::Engine;
use bytes::Bytes;
use ih_gateway::{load_master_key, prepare, serve_state, Config};
use ih_mock::{serve, Mock, Script};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener as TokioListener, TcpStream as TokioStream};

const CANARY: &str = "sk-phase10-provider-secret-canary-0123456789";

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len())
        .any(|window| window == needle)
}

fn snapshot_json(secret: &str) -> String {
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
  "credentials": [{{
    "id": "00000000-0000-0000-0000-000000000004",
    "org_id": "00000000-0000-0000-0000-000000000001",
    "provider": "openai_compatible",
    "base_url": "https://example.com/v1",
    "server_name": "example.com",
    "pinned_addr": "203.0.113.10:443",
    "secret": "{secret}",
    "anthropic_version_default": "2023-06-01"
  }}],
  "deployments": [],
  "routes": [],
  "limits": [],
  "prices": []
}}"#
    )
}

fn temp_dir(tag: &str) -> PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("ih-p10-{tag}-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn write_key_file(tag: &str) -> PathBuf {
    let path = temp_dir(tag).join("master.key");
    let encoded = base64::engine::general_purpose::STANDARD.encode([0x46; 32]);
    std::fs::write(&path, format!("{encoded}\n")).unwrap();
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o600);
    std::fs::set_permissions(&path, perms).unwrap();
    path
}

#[test]
fn the_sealed_blob_never_carries_the_provider_secret() {
    let json = snapshot_json(CANARY);
    let master = [0x46u8; 32];
    let nonce = [0x22u8; 12];
    let blob = ih_core::seal_snapshot(&master, 1, 0, 1, &nonce, json.as_bytes());
    assert!(
        !contains(&blob, CANARY.as_bytes()),
        "the blob that lands in Redis must not carry the plaintext secret"
    );
    let opened = ih_core::open_snapshot(&master, &blob).unwrap();
    assert!(
        contains(&opened.json, CANARY.as_bytes()),
        "the decrypted JSON is allowed to carry it"
    );
}

#[test]
fn a_forced_panic_never_prints_the_provider_secret() {
    let json = snapshot_json(CANARY);
    let snapshot: ih_core::Snapshot = serde_json::from_str(&json).unwrap();
    assert_eq!(snapshot.credentials[0].secret.expose(), CANARY);

    let captured = Arc::new(Mutex::new(String::new()));
    let sink = Arc::clone(&captured);
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        sink.lock().unwrap().push_str(&format!("{info}\n"));
    }));
    let payload = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        panic!("forced panic while holding a decrypted snapshot: {snapshot:?}");
    }));
    std::panic::set_hook(previous);

    let err = payload.expect_err("the panic must unwind");
    let text = err.downcast_ref::<String>().cloned().unwrap_or_else(|| {
        err.downcast_ref::<&str>()
            .map(|s| s.to_string())
            .unwrap_or_default()
    });
    let hook = captured.lock().unwrap().clone();
    assert!(text.contains("forced panic"), "{text}");
    assert!(hook.contains("forced panic"), "{hook}");
    assert!(!text.contains(CANARY), "panic payload leaked: {text}");
    assert!(!hook.contains(CANARY), "panic hook output leaked: {hook}");

    let rendered = format!("{snapshot:?}");
    assert!(rendered.contains("SecretString([redacted])"), "{rendered}");
    assert!(!rendered.contains(CANARY), "{rendered}");
}

#[tokio::test]
async fn the_metrics_scrape_never_carries_the_provider_secret() {
    let listener = TokioListener::bind("127.0.0.1:0").await.unwrap();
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

    let key = load_master_key(&write_key_file("metrics")).unwrap();
    let config = Config::open_upstream(
        key,
        &format!("http://{mock_addr}/v1"),
        CANARY,
        Duration::from_millis(2000),
        Duration::from_secs(10),
        None,
    )
    .unwrap();
    let state = prepare(config).unwrap();
    let public = TokioListener::bind("127.0.0.1:0").await.unwrap();
    let public_addr = public.local_addr().unwrap();
    let admin = TokioListener::bind("127.0.0.1:0").await.unwrap();
    let admin_addr = admin.local_addr().unwrap();
    let served = Arc::clone(&state);
    tokio::spawn(async move {
        let _ = serve_state(public, admin, served).await;
    });

    let (status, _) = post(public_addr, "/v1/chat/completions").await;
    assert_eq!(status, 200);

    let scrape = get(admin_addr, "/metrics").await;
    assert!(scrape.contains("200 OK"), "{scrape}");
    assert!(scrape.contains("ih_snapshot_revision"), "{scrape}");
    assert!(
        !scrape.contains(CANARY),
        "metrics leaked the secret: {scrape}"
    );
    assert!(!scrape.contains("example.com"), "{scrape}");
}

async fn post(addr: SocketAddr, path: &str) -> (u16, String) {
    let body = br#"{"model":"fixture-model","messages":[]}"#;
    let mut stream = TokioStream::connect(addr).await.unwrap();
    let head = format!(
        "POST {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).await.unwrap();
    stream.write_all(body).await.unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.unwrap();
    let text = String::from_utf8_lossy(&raw).into_owned();
    let status: u16 = text.split_whitespace().nth(1).unwrap().parse().unwrap_or(0);
    (status, text)
}

async fn get(addr: SocketAddr, path: &str) -> String {
    let mut stream = TokioStream::connect(addr).await.unwrap();
    let head = format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
    stream.write_all(head.as_bytes()).await.unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.unwrap();
    String::from_utf8_lossy(&raw).into_owned()
}

/// A one-shot upstream on a plain thread. The gateway process dials it.
struct Upstream {
    addr: SocketAddr,
    seen: Arc<Mutex<Vec<String>>>,
}

fn upstream() -> Upstream {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&seen);
    let body = std::fs::read(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../contracts/fixtures/openai/chat_non_stream.json"),
    )
    .unwrap();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { break };
            answer(stream, &sink, &body);
        }
    });
    Upstream { addr, seen }
}

fn answer(mut stream: TcpStream, sink: &Arc<Mutex<Vec<String>>>, body: &[u8]) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut pending = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let header_end = loop {
            if let Some(offset) = pending.windows(4).position(|window| window == b"\r\n\r\n") {
                break offset + 4;
            }
            match stream.read(&mut chunk) {
                Ok(0) => return,
                Ok(n) => pending.extend_from_slice(&chunk[..n]),
                Err(_) => return,
            }
        };
        // One read often contains the headers and the body. Bytes already
        // past the header are part of this request, not a second read.
        let text = String::from_utf8_lossy(&pending[..header_end]).into_owned();
        let length: usize = text
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.trim()
                    .eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse().ok())?
            })
            .unwrap_or(0);
        let total = header_end + length;
        while pending.len() < total {
            match stream.read(&mut chunk) {
                Ok(0) => return,
                Ok(n) => pending.extend_from_slice(&chunk[..n]),
                Err(_) => return,
            }
        }
        sink.lock().unwrap().push(text);
        pending.drain(..total);
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n",
            body.len()
        );
        if stream.write_all(response.as_bytes()).is_err()
            || stream.write_all(body).is_err()
            || stream.flush().is_err()
        {
            return;
        }
    }
}

fn free_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.local_addr().unwrap().port()
}

#[test]
fn the_gateway_log_output_never_carries_the_provider_secret() {
    let upstream = upstream();
    let key = write_key_file("logs");
    let public_port = free_port();
    let admin_port = free_port();
    let mut child = Command::new(env!("CARGO_BIN_EXE_ih-gateway"))
        .env("IH_MASTER_KEY_FILE", &key)
        .env("IH_BENCH_OPEN", "1")
        .env(
            "IH_UPSTREAM_BASE_URL",
            format!("http://{}/v1", upstream.addr),
        )
        .env("IH_UPSTREAM_API_KEY", CANARY)
        .env("IH_BIND", format!("127.0.0.1:{public_port}"))
        .env("IH_ADMIN_BIND", format!("127.0.0.1:{admin_port}"))
        // The pull guard refuses a loopback control plane, so the process
        // never dials 127.0.0.1:8001 while this test runs.
        .env(
            "IH_CONTROL_SNAPSHOT_URL",
            "http://127.0.0.1:8001/internal/snapshot",
        )
        .env_remove("IH_SNAPSHOT_PATH")
        .env_remove("IH_SNAPSHOT_DEV")
        .env_remove("IH_REDIS_URL")
        .env_remove("IH_DATABASE_URL")
        .env_remove("IH_GATEWAY_KEY")
        .env_remove("IH_OBJECT_STORE_URL")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn ih-gateway");

    let deadline = Instant::now() + Duration::from_secs(30);
    let mut ready = false;
    while Instant::now() < deadline {
        if TcpStream::connect(("127.0.0.1", public_port)).is_ok() {
            ready = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(ready, "the gateway never bound its public port");

    let mut stream = TcpStream::connect(("127.0.0.1", public_port)).unwrap();
    let body = br#"{"model":"fixture-model","messages":[]}"#;
    let request = format!(
        "POST /v1/chat/completions HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
        body.len()
    );
    stream.write_all(request.as_bytes()).unwrap();
    stream.write_all(body).unwrap();
    let mut response = Vec::new();
    stream.read_to_end(&mut response).unwrap();
    let response = String::from_utf8_lossy(&response).into_owned();
    assert!(response.contains("200 OK"), "{response}");

    let mut admin = TcpStream::connect(("127.0.0.1", admin_port)).unwrap();
    admin
        .write_all(b"GET /metrics HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .unwrap();
    let mut scrape = Vec::new();
    admin.read_to_end(&mut scrape).unwrap();
    let scrape = String::from_utf8_lossy(&scrape).into_owned();
    assert!(scrape.contains("ih_snapshot_revision"), "{scrape}");

    let _ = child.kill();
    let output = child.wait_with_output().expect("gateway exit");
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();

    // The secret was live in the process and on the wire to the upstream.
    let seen = upstream.seen.lock().unwrap().clone();
    assert!(
        seen.iter().any(|head| head
            .to_ascii_lowercase()
            .contains(&CANARY.to_ascii_lowercase())),
        "the upstream never saw the credential"
    );

    assert!(
        stdout.contains("\"request_id\""),
        "no access log line was written: {stdout}"
    );
    assert!(stderr.contains("ih-gateway listening"), "{stderr}");
    assert!(
        !stdout.contains(CANARY),
        "the access log leaked the provider secret: {stdout}"
    );
    assert!(
        !stderr.contains(CANARY),
        "the process stderr leaked the provider secret: {stderr}"
    );
    assert!(
        !scrape.contains(CANARY),
        "the metrics scrape leaked the provider secret: {scrape}"
    );
}
