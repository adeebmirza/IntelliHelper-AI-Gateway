//! Background snapshot pull. The request path never waits on this task.
//!
//! Boot reads the last-known-good file. The 2 second poll then pulls the
//! control plane over HTTP or HTTPS. A blob whose revision is not strictly
//! newer is ignored. Loopback addresses are never dialed.

use crate::config::State;
use ih_core::{open_snapshot, Snapshot};
use std::io::{Read, Write};
use std::net::{IpAddr, TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::time::Duration;

pub fn pull_is_allowed(url: &str) -> bool {
    let Some(host) = pull_host(url) else {
        return false;
    };
    if host.eq_ignore_ascii_case("localhost") || host.eq_ignore_ascii_case("ip6-localhost") {
        return false;
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        return !pull_ip_blocked(ip);
    }
    let port = pull_port(url).unwrap_or(80);
    match (host.as_str(), port).to_socket_addrs() {
        Ok(addrs) => {
            let mut any = false;
            for addr in addrs {
                any = true;
                if pull_ip_blocked(addr.ip()) {
                    return false;
                }
            }
            any
        }
        Err(_) => false,
    }
}

fn pull_ip_blocked(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(value) => value.is_loopback(),
        IpAddr::V6(value) => {
            value.is_loopback()
                || value
                    .to_ipv4_mapped()
                    .is_some_and(|mapped| mapped.is_loopback())
        }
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
    if state
        .published()
        .is_some_and(|current| snapshot.revision <= current.snapshot.revision)
    {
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
        if let Some(path) = &state.lkg_path {
            if let Ok(blob) = std::fs::read(path) {
                let _ = ingest(&state, &blob);
            }
        }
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

fn pull_port(url: &str) -> Option<u16> {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))?;
    let authority = rest.split('/').next().unwrap_or("");
    let tls = url.starts_with("https://");
    if let Some(host) = authority.strip_prefix('[') {
        let rest = host.split_once(']')?.1;
        return rest
            .strip_prefix(':')
            .and_then(|port| port.parse().ok())
            .or(Some(if tls { 443 } else { 80 }));
    }
    match authority.rsplit_once(':') {
        Some((_, port)) => port.parse().ok(),
        None => Some(if tls { 443 } else { 80 }),
    }
}

fn http_get(url: &str, token: &str) -> Option<Vec<u8>> {
    let tls = url.starts_with("https://");
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))?;
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, "/"),
    };
    let host = pull_host(url)?;
    let port = pull_port(url)?;
    let addr = (host.as_str(), port)
        .to_socket_addrs()
        .ok()?
        .find(|addr| !pull_ip_blocked(addr.ip()))?;
    let mut tcp = TcpStream::connect_timeout(&addr, Duration::from_millis(500)).ok()?;
    tcp.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
    tcp.set_write_timeout(Some(Duration::from_secs(2))).ok()?;
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {authority}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
    );
    let mut bytes = Vec::new();
    if tls {
        let config = crate::config::rustls_config().ok()?;
        let name = rustls::pki_types::ServerName::try_from(host).ok()?;
        let mut connection = rustls::ClientConnection::new(Arc::new(config), name).ok()?;
        let mut stream = rustls::Stream::new(&mut connection, &mut tcp);
        stream.write_all(request.as_bytes()).ok()?;
        stream.read_to_end(&mut bytes).ok()?;
    } else {
        tcp.write_all(request.as_bytes()).ok()?;
        tcp.read_to_end(&mut bytes).ok()?;
    }
    let (status, body) = crate::http::decode_response(&bytes)?;
    if status != 200 {
        return None;
    }
    Some(body)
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
        if state.redis_configured {
            if let Ok(store) = crate::redis_lease::RedisStore::from_env() {
                lease_loop(state, store);
                return;
            }
        }
        let store = ih_core::MemoryStore::new();
        store.set_down(true);
        lease_loop(state, store);
    });
}

fn lease_loop<S: ih_core::Store>(state: Arc<State>, store: S) {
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
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_gateway_does_not_dial_loopback_port_8001() {
        assert!(!pull_is_allowed("http://127.0.0.1:8001/internal/snapshot"));
        assert!(!pull_is_allowed("http://127.0.0.2:9/internal/snapshot"));
        assert!(!pull_is_allowed("http://localhost:8001/internal/snapshot"));
        assert!(!pull_is_allowed(
            "http://[::ffff:127.0.0.1]:9/internal/snapshot"
        ));
        assert!(pull_is_allowed("http://203.0.113.10:9/internal/snapshot"));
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
            "project_ids": ["00000000-0000-0000-0000-000000000003"],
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
                "project_ids": ["00000000-0000-0000-0000-000000000003"],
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
