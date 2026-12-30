//! Phase 10 item 2. The virtual-key secret compare is `subtle::ConstantTimeEq`.
//!
//! Three independent pieces of evidence: the crate depends on `subtle`, the
//! compare itself is a single `ct_eq` call with no short-circuiting operator,
//! and the behavioural vectors agree with `subtle` for every single-bit
//! difference. `IH_INTERNAL_TOKEN` and `IH_ADMIN_TOKEN` are covered by
//! `services/control/tests/test_phase10_security.py` and the report.

use ih_core::{hashes_equal, key_id_b64, secret_hash_b64, KeyIndex, Snapshot};
use std::path::PathBuf;
use subtle::ConstantTimeEq;

fn source(relative: &str) -> String {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(relative);
    std::fs::read_to_string(&path).unwrap_or_else(|err| panic!("read {}: {err}", path.display()))
}

/// The text between the first `{` after `signature` and its matching `}`.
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

#[test]
fn the_virtual_key_compare_is_subtle() {
    let manifest = source("Cargo.toml");
    assert!(
        manifest.contains("subtle = \"2\""),
        "ih-core must depend on subtle"
    );

    let keys = source("src/keys.rs");
    assert!(
        keys.contains("use subtle::ConstantTimeEq;"),
        "keys.rs must import the constant-time trait"
    );

    let compare = body_of(&keys, "pub fn hashes_equal");
    assert!(
        compare.contains("ct_eq"),
        "hashes_equal must call ct_eq: {compare}"
    );
    assert!(
        !compare.contains("=="),
        "hashes_equal must not short-circuit on a plain compare: {compare}"
    );

    let authenticate = body_of(&keys, "pub fn authenticate");
    assert!(
        authenticate.contains("hashes_equal("),
        "authenticate must route the digest compare through hashes_equal"
    );
    assert!(
        !authenticate.contains("secret_hash ==") && !authenticate.contains("== row.secret_hash"),
        "authenticate must not compare a digest directly: {authenticate}"
    );
    assert!(
        authenticate.contains("DUMMY_HASH"),
        "an unknown key id must still run the compare"
    );
}

#[test]
fn hashes_equal_agrees_with_subtle_for_every_single_bit_flip() {
    let stored = [0x11u8; 32];
    assert!(hashes_equal(&stored, &stored));
    assert_eq!(
        hashes_equal(&stored, &stored),
        bool::from(stored.ct_eq(&stored))
    );
    for index in 0..32 {
        for bit in 0..8 {
            let mut presented = stored;
            presented[index] ^= 1u8 << bit;
            assert!(!hashes_equal(&stored, &presented));
            assert_eq!(
                hashes_equal(&stored, &presented),
                bool::from(stored.ct_eq(&presented))
            );
        }
    }
}

fn snapshot_json(id: &[u8; 16], secret: &[u8; 32]) -> String {
    format!(
        r#"{{
  "schema_major": 1,
  "schema_minor": 0,
  "revision": 1,
  "compiled_at": "2026-12-16T00:00:00Z",
  "organizations": [{{"id": "00000000-0000-0000-0000-000000000001", "request_body_retention": "off"}}],
  "teams": [{{"id": "00000000-0000-0000-0000-000000000002", "org_id": "00000000-0000-0000-0000-000000000001"}}],
  "projects": [{{"id": "00000000-0000-0000-0000-000000000003", "org_id": "00000000-0000-0000-0000-000000000001", "team_id": "00000000-0000-0000-0000-000000000002", "environment": "development", "ip_allowlist": []}}],
  "keys": [{{
    "key_id_b64": "{}",
    "org_id": "00000000-0000-0000-0000-000000000001",
    "team_id": "00000000-0000-0000-0000-000000000002",
    "project_id": "00000000-0000-0000-0000-000000000003",
    "project_ids": ["00000000-0000-0000-0000-000000000003"],
    "prefix": "ihk_test_",
    "secret_hash_b64": "{}",
    "model_allowlist": null,
    "expires_at": null
  }}],
  "credentials": [],
  "deployments": [],
  "routes": [],
  "limits": [],
  "prices": []
}}"#,
        key_id_b64(id),
        secret_hash_b64(secret)
    )
}

fn token(prefix: &str, id: &[u8; 16], secret: &[u8; 32]) -> String {
    format!("{prefix}{}_{}", encode_base32(id), encode_base32(secret))
}

fn encode_base32(data: &[u8]) -> String {
    const ALPH: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let mut out = String::new();
    let mut bits = 0u32;
    let mut nbits = 0u32;
    for byte in data {
        bits = (bits << 8) | u32::from(*byte);
        nbits += 8;
        while nbits >= 5 {
            nbits -= 5;
            out.push(ALPH[((bits >> nbits) & 31) as usize] as char);
            bits &= (1 << nbits) - 1;
        }
    }
    if nbits > 0 {
        out.push(ALPH[((bits << (5 - nbits)) & 31) as usize] as char);
    }
    out
}

#[test]
fn a_matching_unknown_and_expired_key_all_take_the_same_compare() {
    let id = [0x11u8; 16];
    let secret = [0x22u8; 32];
    let snapshot: Snapshot = serde_json::from_str(&snapshot_json(&id, &secret)).unwrap();
    let index = KeyIndex::from_snapshot(&snapshot).unwrap();
    assert!(index.enforces());

    let good = token("ihk_test_", &id, &secret);
    assert!(index.authenticate(&good, 1_700_000_000).is_some());

    let mut flipped = secret;
    flipped[31] ^= 0x01;
    assert!(index
        .authenticate(&token("ihk_test_", &id, &flipped), 1_700_000_000)
        .is_none());

    let other = [0x33u8; 16];
    assert!(index
        .authenticate(&token("ihk_test_", &other, &secret), 1_700_000_000)
        .is_none());
    assert!(index
        .authenticate(&token("ihk_live_", &id, &secret), 1_700_000_000)
        .is_none());
    assert!(index.authenticate("not-a-token", 1_700_000_000).is_none());

    let mut document: serde_json::Value =
        serde_json::from_str(&snapshot_json(&id, &secret)).unwrap();
    document["keys"][0]["expires_at"] = serde_json::json!("2000-01-01T00:00:00Z");
    let expired: Snapshot = serde_json::from_value(document).unwrap();
    let index = KeyIndex::from_snapshot(&expired).unwrap();
    assert!(index.authenticate(&good, 1_700_000_000).is_none());
}
