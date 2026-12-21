//! Phase 10 item 5 and the gateway half of items 2 and 7.
//!
//! Item 5: an admin port on `0.0.0.0` refuses to boot, even though no
//! `IH_ADMIN_TOKEN` exists to gate it. Item 2: the gateway key compare is
//! `subtle`. Item 7: neither gateway port serves `/internal/snapshot`.

use base64::Engine;
use bytes::Bytes;
use ih_gateway::{load_master_key, prepare, serve_state, validate_binds, BootError, Config};
use ih_mock::{serve, Mock, Script};
use std::net::{SocketAddr, TcpListener};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener as TokioListener, TcpStream as TokioStream};

const GATEWAY_KEY: &str = "phase10-gateway-key";
const WRONG_KEY: &str = "phase10-gateway-key-wrong";

fn source(relative: &str) -> String {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(relative);
    std::fs::read_to_string(&path).unwrap_or_else(|err| panic!("read {}: {err}", path.display()))
}

fn body_of(text: &str, signature: &str) -> String {
    let rest = text
        .split_once(signature)
        .unwrap_or_else(|| panic!("{signature} is missing"))
        .1;
    let rest = rest.split_once('{').expect("a function body").1;
    let mut depth = 1usize;
    for (index, ch) in rest.char_indices() {
        match ch {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return rest[..index].to_string();
                }
            }
            _ => {}
        }
    }
    panic!("{signature} has no closing brace");
}

fn write_key_file() -> PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("ih-p10-bind-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("master.key");
    let encoded = base64::engine::general_purpose::STANDARD.encode([0x46; 32]);
    std::fs::write(&path, format!("{encoded}\n")).unwrap();
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o600);
    std::fs::set_permissions(&path, perms).unwrap();
    path
}

#[test]
fn a_non_loopback_admin_bind_is_refused() {
    let public: SocketAddr = "127.0.0.1:8080".parse().unwrap();
    for admin in ["0.0.0.0:8081", "[::]:8081", "10.0.0.5:8081"] {
        let admin: SocketAddr = admin.parse().unwrap();
        assert!(
            matches!(
                validate_binds(false, public, admin),
                Err(BootError::AdminNonLoopback)
            ),
            "{admin} must be refused"
        );
    }
    for admin in ["127.0.0.1:8081", "[::1]:8081"] {
        let admin: SocketAddr = admin.parse().unwrap();
        assert!(validate_binds(false, public, admin).is_ok(), "{admin}");
    }
    assert!(matches!(
        validate_binds(
            true,
            "0.0.0.0:8080".parse().unwrap(),
            "127.0.0.1:8081".parse().unwrap()
        ),
        Err(BootError::BenchNonLoopback)
    ));
}

#[test]
fn the_process_refuses_to_boot_with_a_public_admin_bind() {
    // Hold the admin address. A process that got past validation would fail
    // with "address in use" instead of the bind error.
    let held = TcpListener::bind("0.0.0.0:0").unwrap();
    let admin = held.local_addr().unwrap();
    let key = write_key_file();
    let output = Command::new(env!("CARGO_BIN_EXE_ih-gateway"))
        .env("IH_MASTER_KEY_FILE", &key)
        .env("IH_BIND", "127.0.0.1:0")
        .env("IH_ADMIN_BIND", admin.to_string())
        .env("IH_ADMIN_TOKEN", "phase10-admin-token")
        .env_remove("IH_SNAPSHOT_PATH")
        .env_remove("IH_SNAPSHOT_DEV")
        .env_remove("IH_BENCH_OPEN")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .expect("run ih-gateway");
    assert!(
        !output.status.success(),
        "the gateway booted with a public admin bind"
    );
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    assert!(
        stderr.contains("admin bind must be loopback"),
        "expected the bind refusal, got: {stderr}"
    );
}

#[test]
fn the_gateway_key_compare_is_subtle() {
    let manifest = source("Cargo.toml");
    assert!(
        manifest.contains("subtle = \"2\""),
        "ih-gateway must depend on subtle"
    );
    let config = source("src/config.rs");
    assert!(config.contains("use subtle::ConstantTimeEq;"));
    let compare = body_of(&config, "pub fn matches");
    assert!(compare.contains("ct_eq"), "{compare}");
    assert!(
        !compare.contains("=="),
        "the gateway key compare must not short-circuit: {compare}"
    );
}

async fn exchange(addr: SocketAddr, request: &str) -> String {
    let mut stream = TokioStream::connect(addr).await.unwrap();
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.unwrap();
    String::from_utf8_lossy(&raw).into_owned()
}

#[tokio::test]
async fn the_gateway_key_is_compared_and_neither_port_serves_internal_snapshot() {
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

    let key = load_master_key(&write_key_file()).unwrap();
    let config = Config::open_upstream(
        key,
        &format!("http://{mock_addr}/v1"),
        "upstream-key",
        Duration::from_millis(2000),
        Duration::from_secs(10),
        Some(GATEWAY_KEY),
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

    let body = br#"{"model":"fixture-model","messages":[]}"#;
    let post = |token: &str| {
        format!(
            "POST /v1/chat/completions HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            body.len(),
            std::str::from_utf8(body).unwrap()
        )
    };
    let good = exchange(public_addr, &post(GATEWAY_KEY)).await;
    assert!(good.contains("200 OK"), "{good}");
    let bad = exchange(public_addr, &post(WRONG_KEY)).await;
    assert!(bad.contains("401"), "{bad}");
    let missing = exchange(
        public_addr,
        "POST /v1/chat/completions HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    )
    .await;
    assert!(missing.contains("401"), "{missing}");
    assert_eq!(mock.connection_count(), 1);

    for addr in [public_addr, admin_addr] {
        let response = exchange(
            addr,
            "GET /internal/snapshot HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(response.contains("404"), "{addr}: {response}");
        assert!(!response.contains("snapshot"), "{addr}: {response}");
    }
    let metrics_on_public = exchange(
        public_addr,
        "GET /metrics HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(metrics_on_public.contains("404"), "{metrics_on_public}");
}
