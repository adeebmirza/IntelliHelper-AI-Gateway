//! Background snapshot pull. The request path never waits on this task.
//!
//! Boot and the 2 second poll take the highest authentic revision among the
//! private control-plane pull, Redis, and the last-known-good file. A blob
//! whose revision is not strictly newer is ignored. `127.0.0.1:8001` is never dialed.

use crate::config::State;
use ih_core::{open_snapshot, Snapshot};
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::time::Duration;

pub fn pull_is_allowed(url: &str) -> bool {
    let Some(host) = pull_host(url) else {
        return false;
    };
    if host == "127.0.0.1" || host.eq_ignore_ascii_case("localhost") || host == "::1" {
        return false;
    }
    match (host.as_str(), 0u16).to_socket_addrs() {
        Ok(addrs) => addrs
            .into_iter()
            .all(|addr| addr.ip() != IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1))),
        Err(_) => true,
    }
}

pub fn ingest(state: &State, blob: &[u8]) -> bool {
    let master = state.master_bytes();
    let opened = match open_snapshot(&master, blob) {
        Ok(opened) => opened,
        Err(_) => return false,
    };
    if opened.major != 1 {
        state.metrics.add_snapshot_rejected();
        return false;
    }
    let snapshot: Snapshot = match serde_json::from_slice(&opened.json) {
        Ok(snapshot) => snapshot,
        Err(_) => return false,
    };
    if snapshot.revision != opened.revision {
        return false;
    }
    let before = state.current_revision();
    if state.try_publish(snapshot).is_err() {
        return false;
    }
    if state.current_revision() > before {
        if let Some(path) = &state.lkg_path {
            let _ = write_lkg(path, blob);
        }
        return true;
    }
    false
}

pub fn spawn(state: Arc<State>) {
    std::thread::spawn(move || {
        let url = std::env::var("IH_CONTROL_SNAPSHOT_URL")
            .unwrap_or_else(|_| "http://ih-control:8001/internal/snapshot".to_string());
        let token = std::env::var("IH_INTERNAL_TOKEN").unwrap_or_default();
        loop {
            if pull_is_allowed(&url) {
                if let Some(blob) = http_get(&url, &token) {
                    let _ = ingest(&state, &blob);
                }
            }
            std::thread::sleep(Duration::from_secs(2));
        }
    });
}

fn pull_host(url: &str) -> Option<String> {
    let rest = url
        .strip_prefix("http://")
        .or_else(|| url.strip_prefix("https://"))?;
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    if let Some(host) = authority.strip_prefix('[') {
        return host.split(']').next().map(str::to_string);
    }
    Some(authority.split(':').next().unwrap_or("").to_string())
}

fn http_get(url: &str, token: &str) -> Option<Vec<u8>> {
    let rest = url.strip_prefix("http://")?;
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, "/"),
    };
    let host = pull_host(url)?;
    let port = authority
        .rsplit_once(':')
        .and_then(|(_, port)| port.parse().ok())
        .unwrap_or(80);
    let addr = (host.as_str(), port).to_socket_addrs().ok()?.next()?;
    if addr.ip() == IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)) {
        return None;
    }
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(500)).ok()?;
    stream
        .set_read_timeout(Some(Duration::from_millis(500)))
        .ok()?;
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {authority}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).ok()?;
    let mut bytes = Vec::new();
    stream.read_to_end(&mut bytes).ok()?;
    let header_end = bytes.windows(4).position(|window| window == b"\r\n\r\n")?;
    let status = bytes.get(9..12)?;
    if status != b"200" {
        return None;
    }
    Some(bytes[header_end + 4..].to_vec())
}

fn write_lkg(path: &std::path::Path, blob: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, blob)?;
    let mut perms = std::fs::metadata(path)?.permissions();
    use std::os::unix::fs::PermissionsExt;
    perms.set_mode(0o600);
    std::fs::set_permissions(path, perms)
}

pub fn spawn_leases(state: Arc<State>) {
    std::thread::spawn(move || {
        let store = ih_core::MemoryStore::new();
        if !state.redis_configured {
            store.set_down(true);
        }
        let mut engine = ih_core::Engine::new(
            ih_core::Books::from_specs(state.replica_count, Vec::new(), !state.redis_configured),
            store,
        );
        loop {
            if let Some(published) = state.published() {
                engine.set_books(published.limits.clone());
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or(Duration::ZERO)
                    .as_secs() as i64;
                engine.tick(now);
                state
                    .metrics
                    .set_lease_degraded(published.limits.degraded());
                state
                    .metrics
                    .set_lease_dropped(published.limits.dropped_deltas());
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_gateway_does_not_dial_loopback_port_8001() {
        assert!(!pull_is_allowed("http://127.0.0.1:8001/internal/snapshot"));
        assert!(!pull_is_allowed("http://localhost:8001/internal/snapshot"));
        assert!(pull_is_allowed("http://127.0.0.2:9/internal/snapshot"));
    }

    #[test]
    fn a_bad_tag_keeps_the_previous_revision() {
        let json = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../contracts/fixtures/snapshot/minimal.json"
        ))
        .unwrap();
        let mut newer: serde_json::Value = serde_json::from_slice(&json).unwrap();
        newer["revision"] = serde_json::json!(2);
        newer["credentials"] = serde_json::json!([{
            "id": "00000000-0000-0000-0000-000000000004",
            "org_id": "00000000-0000-0000-0000-000000000001",
            "provider": "openai_compatible",
            "base_url": "https://example.com/v1",
            "server_name": "example.com",
            "pinned_addr": "203.0.113.10:443",
            "secret": "phase6-fixture-secret",
            "anthropic_version_default": "2023-06-01"
        }]);
        newer["organizations"] = serde_json::json!([
            {"id": "00000000-0000-0000-0000-000000000001", "request_body_retention": "off"}
        ]);
        newer["teams"] = serde_json::json!([{
            "id": "00000000-0000-0000-0000-000000000002",
            "org_id": "00000000-0000-0000-0000-000000000001"
        }]);
        newer["projects"] = serde_json::json!([{
            "id": "00000000-0000-0000-0000-000000000003",
            "org_id": "00000000-0000-0000-0000-000000000001",
            "team_id": "00000000-0000-0000-0000-000000000002",
            "environment": "development",
            "ip_allowlist": []
        }]);
        newer["keys"] = serde_json::json!([{
            "key_id_b64": "EREREREREREREREREREREQ==",
            "org_id": "00000000-0000-0000-0000-000000000001",
            "team_id": "00000000-0000-0000-0000-000000000002",
            "project_id": "00000000-0000-0000-0000-000000000003",
            "prefix": "ihk_test_",
            "secret_hash_b64": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
            "model_allowlist": null,
            "expires_at": null
        }]);
        let newer_json = serde_json::to_vec(&newer).unwrap();
        let master = [0x11u8; 32];
        let nonce = [0x22u8; 12];
        let first = ih_core::seal_snapshot(&master, 1, 0, 1, &nonce, &json);
        let mut forged = ih_core::seal_snapshot(&master, 1, 0, 2, &nonce, &newer_json);
        let last = forged.len() - 1;
        forged[last] ^= 0xff;
        let state = crate::prepare(crate::Config::process_only(crate::MasterKey(master))).unwrap();
        assert!(ingest(&state, &first));
        assert_eq!(state.current_revision(), 1);
        assert!(!ingest(&state, &forged));
        assert_eq!(state.current_revision(), 1);
        let good = ih_core::seal_snapshot(&master, 1, 0, 2, &nonce, &newer_json);
        assert!(ingest(&state, &good));
        assert_eq!(state.current_revision(), 2);
        assert_eq!(state.published().unwrap().snapshot.keys.len(), 1);
        let shown = format!(
            "{:?}",
            state.published().unwrap().snapshot.credentials[0].secret
        );
        assert!(!shown.contains("phase6-fixture-secret"));
        assert!(!ingest(&state, &first));
        assert_eq!(state.current_revision(), 2);
        let unknown = ih_core::seal_snapshot(&master, 9, 0, 3, &nonce, &newer_json);
        assert!(!ingest(&state, &unknown));
        assert_eq!(state.current_revision(), 2);
        assert!(state.metrics.snapshot_rejected() > 0);
        let mut revoked = newer;
        revoked["revision"] = serde_json::json!(3);
        revoked["keys"] = serde_json::json!([]);
        let revoked_json = serde_json::to_vec(&revoked).unwrap();
        let revoked_blob = ih_core::seal_snapshot(&master, 1, 0, 3, &nonce, &revoked_json);
        assert!(ingest(&state, &revoked_blob));
        assert!(state.published().unwrap().snapshot.keys.is_empty());
    }

    #[test]
    #[ignore]
    fn ten_thousand_keys_decrypt_and_swap() {
        let mut keys = Vec::with_capacity(10_000);
        for index in 0..10_000u32 {
            let mut id = [0u8; 16];
            id[..4].copy_from_slice(&index.to_be_bytes());
            keys.push(serde_json::json!({
                "key_id_b64": b64(&id),
                "org_id": "00000000-0000-0000-0000-000000000001",
                "team_id": "00000000-0000-0000-0000-000000000002",
                "project_id": "00000000-0000-0000-0000-000000000003",
                "prefix": "ihk_test_",
                "secret_hash_b64": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "model_allowlist": null,
                "expires_at": null
            }));
        }
        let doc = serde_json::json!({
            "schema_major": 1,
            "schema_minor": 0,
            "revision": 1,
            "compiled_at": "2026-12-16T00:00:00Z",
            "organizations": [{"id": "00000000-0000-0000-0000-000000000001", "request_body_retention": "off"}],
            "teams": [{"id": "00000000-0000-0000-0000-000000000002", "org_id": "00000000-0000-0000-0000-000000000001"}],
            "projects": [{
                "id": "00000000-0000-0000-0000-000000000003",
                "org_id": "00000000-0000-0000-0000-000000000001",
                "team_id": "00000000-0000-0000-0000-000000000002",
                "environment": "development",
                "ip_allowlist": []
            }],
            "keys": keys,
            "credentials": [],
            "deployments": [],
            "routes": [],
            "limits": [],
            "prices": []
        });
        let plain = serde_json::to_vec(&doc).unwrap();
        assert!(plain.len() < 15 * 1024 * 1024, "json {}", plain.len());
        let master = [0x11u8; 32];
        let nonce = [0x22u8; 12];
        let blob = ih_core::seal_snapshot(&master, 1, 0, 1, &nonce, &plain);
        let state = crate::prepare(crate::Config::process_only(crate::MasterKey(master))).unwrap();
        let started = std::time::Instant::now();
        assert!(ingest(&state, &blob));
        let elapsed = started.elapsed();
        eprintln!(
            "ten_thousand_keys json_bytes={} elapsed_us={}",
            plain.len(),
            elapsed.as_micros()
        );
        assert!(
            elapsed < std::time::Duration::from_millis(50),
            "{elapsed:?}"
        );
    }

    fn b64(bytes: &[u8]) -> String {
        const ALPH: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::new();
        let mut index = 0;
        while index + 3 <= bytes.len() {
            let n = ((bytes[index] as u32) << 16)
                | ((bytes[index + 1] as u32) << 8)
                | bytes[index + 2] as u32;
            out.push(ALPH[((n >> 18) & 63) as usize] as char);
            out.push(ALPH[((n >> 12) & 63) as usize] as char);
            out.push(ALPH[((n >> 6) & 63) as usize] as char);
            out.push(ALPH[(n & 63) as usize] as char);
            index += 3;
        }
        if index < bytes.len() {
            let remain = bytes.len() - index;
            let mut n = (bytes[index] as u32) << 16;
            if remain == 2 {
                n |= (bytes[index + 1] as u32) << 8;
            }
            out.push(ALPH[((n >> 18) & 63) as usize] as char);
            out.push(ALPH[((n >> 12) & 63) as usize] as char);
            if remain == 2 {
                out.push(ALPH[((n >> 6) & 63) as usize] as char);
                out.push('=');
            } else {
                out.push('=');
                out.push('=');
            }
        }
        out
    }
}
