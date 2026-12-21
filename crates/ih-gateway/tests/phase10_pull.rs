//! Phase 10 item 8. An older authentic blob never rolls a running process
//! backward while the control plane serves a higher revision.
//!
//! The fake control plane answers the real pull path with authentic sealed
//! blobs. The process takes revision 7, the control plane then serves an
//! authentic revision 3, and the process stays at 7.

use base64::Engine;
use ih_gateway::{load_master_key, prepare, serve_state, Config, State};
use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener, UdpSocket};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::TcpListener as TokioListener;

const TOKEN: &str = "phase10-internal-token";

struct Control {
    url: String,
    blob: Arc<Mutex<Vec<u8>>>,
    hits: Arc<AtomicUsize>,
    headers: Arc<Mutex<Vec<String>>>,
}

/// A non-loopback host the pull guard allows and `http_get` will dial.
fn dialable_host() -> String {
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("8.8.8.8:80").is_ok() {
            if let Ok(addr) = sock.local_addr() {
                if !addr.ip().is_loopback() && !addr.ip().is_unspecified() {
                    return addr.ip().to_string();
                }
            }
        }
    }
    "0.0.0.0".to_string()
}

fn control_plane() -> Control {
    let listener = TcpListener::bind("0.0.0.0:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let blob = Arc::new(Mutex::new(Vec::new()));
    let hits = Arc::new(AtomicUsize::new(0));
    let headers = Arc::new(Mutex::new(Vec::new()));
    let (served, counted, recorded) = (Arc::clone(&blob), Arc::clone(&hits), Arc::clone(&headers));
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
            recorded
                .lock()
                .unwrap()
                .push(String::from_utf8_lossy(&head).into_owned());
            let body = served.lock().unwrap().clone();
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(response.as_bytes());
            let _ = stream.write_all(&body);
            let _ = stream.flush();
            let _ = stream.shutdown(Shutdown::Both);
        }
    });
    Control {
        url: format!("http://{}:{port}/internal/snapshot", dialable_host()),
        blob,
        hits,
        headers,
    }
}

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
    let dir = std::env::temp_dir().join(format!("ih-p10-pull-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("master.key");
    let encoded = base64::engine::general_purpose::STANDARD.encode([0x46; 32]);
    std::fs::write(&path, format!("{encoded}\n")).unwrap();
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o600);
    std::fs::set_permissions(&path, perms).unwrap();
    path
}

async fn wait_for(state: &State, revision: u64, what: &str) {
    let deadline = Instant::now() + Duration::from_secs(30);
    while state.current_revision() != revision {
        assert!(
            Instant::now() < deadline,
            "{what}: wanted revision {revision}, still at {}",
            state.current_revision()
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn an_older_authentic_blob_never_rolls_a_running_process_backward() {
    let control = control_plane();
    let key = load_master_key(&write_key_file()).unwrap();
    let state = prepare(Config::process_only(key)).unwrap();
    let master = state.master_bytes();
    let nonce = [0x22u8; 12];
    let newer = ih_core::seal_snapshot(&master, 1, 0, 7, &nonce, &minimal(7));
    let older = ih_core::seal_snapshot(&master, 1, 0, 3, &nonce, &minimal(3));
    let newest = ih_core::seal_snapshot(&master, 1, 0, 9, &nonce, &minimal(9));

    *control.blob.lock().unwrap() = newer;
    std::env::set_var("IH_CONTROL_SNAPSHOT_URL", &control.url);
    std::env::set_var("IH_INTERNAL_TOKEN", TOKEN);

    let public = TokioListener::bind("127.0.0.1:0").await.unwrap();
    let admin = TokioListener::bind("127.0.0.1:0").await.unwrap();
    let served = Arc::clone(&state);
    tokio::spawn(async move {
        let _ = serve_state(public, admin, served).await;
    });

    wait_for(&state, 7, "the process never took the first pull").await;

    // The control plane now serves an older but authentic blob.
    *control.blob.lock().unwrap() = older;
    let hits_before = control.hits.load(Ordering::Relaxed);
    tokio::time::sleep(Duration::from_secs(6)).await;
    assert!(
        control.hits.load(Ordering::Relaxed) > hits_before,
        "the poll must keep running for this to mean anything"
    );
    assert_eq!(
        state.current_revision(),
        7,
        "an older authentic blob rolled the process backward"
    );

    // The process is not stuck: a newer revision still lands.
    *control.blob.lock().unwrap() = newest;
    wait_for(&state, 9, "a newer revision was refused").await;

    let headers = control.headers.lock().unwrap().clone();
    assert!(!headers.is_empty());
    for head in &headers {
        assert!(
            head.to_ascii_lowercase()
                .contains(&format!("authorization: bearer {TOKEN}").to_ascii_lowercase()),
            "the pull must present the internal token: {head}"
        );
    }
}
