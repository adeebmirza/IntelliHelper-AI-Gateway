//! Phase 10 item 9. The gateway never dials the loopback control port.
//!
//! A stand-in for `127.0.0.1:8001` is bound and would answer with an
//! authentic newer blob. The pull guard must refuse it before any socket is
//! opened, so the connection counter stays at zero and the revision never
//! moves. The pure guard cases live in the `snapshot` unit tests.

use base64::Engine;
use ih_gateway::{load_master_key, prepare, serve_state, Config};
use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener as TokioListener;

fn minimal(revision: u64) -> Vec<u8> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../contracts/fixtures/snapshot/minimal.json");
    let mut document: serde_json::Value =
        serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    document["revision"] = serde_json::json!(revision);
    serde_json::to_vec(&document).unwrap()
}

fn write_key_file() -> PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("ih-p10-loop-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("master.key");
    let encoded = base64::engine::general_purpose::STANDARD.encode([0x46; 32]);
    std::fs::write(&path, format!("{encoded}\n")).unwrap();
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o600);
    std::fs::set_permissions(&path, perms).unwrap();
    path
}

#[tokio::test]
async fn the_gateway_never_dials_the_loopback_control_port() {
    // Prefer the real 8001 so the assertion is about the bar's port.
    let listener = TcpListener::bind("127.0.0.1:8001")
        .or_else(|_| TcpListener::bind("127.0.0.1:0"))
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let hits = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&hits);

    let key = load_master_key(&write_key_file()).unwrap();
    let state = prepare(Config::process_only(key)).unwrap();
    let master = state.master_bytes();
    let blob = ih_core::seal_snapshot(&master, 1, 0, 7, &[0x22u8; 12], &minimal(7));

    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { break };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
            counted.fetch_add(1, Ordering::Relaxed);
            let mut head = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                match stream.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => head.extend_from_slice(&buf[..n]),
                    Err(_) => break,
                }
                if head.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                blob.len()
            );
            let _ = stream.write_all(response.as_bytes());
            let _ = stream.write_all(&blob);
            let _ = stream.flush();
            let _ = stream.shutdown(Shutdown::Both);
        }
    });

    std::env::set_var(
        "IH_CONTROL_SNAPSHOT_URL",
        format!("http://127.0.0.1:{}/internal/snapshot", addr.port()),
    );
    std::env::set_var("IH_INTERNAL_TOKEN", "phase10-internal-token");

    let public = TokioListener::bind("127.0.0.1:0").await.unwrap();
    let admin = TokioListener::bind("127.0.0.1:0").await.unwrap();
    let served = Arc::clone(&state);
    tokio::spawn(async move {
        let _ = serve_state(public, admin, served).await;
    });

    tokio::time::sleep(Duration::from_secs(6)).await;
    assert_eq!(
        hits.load(Ordering::Relaxed),
        0,
        "the gateway dialed the loopback control port"
    );
    assert_eq!(state.current_revision(), 0);
}
