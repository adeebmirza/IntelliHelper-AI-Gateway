//! Virtual keys. The token is `ihk_live_<id>_<secret>` or `ihk_test_<id>_<secret>`.
//! `id` is 16 bytes and `secret` is 32 bytes, both base32 without padding.
//! The snapshot stores SHA-256 of the raw secret. Compare with `subtle`.

use crate::{ProjectEnvironment, Snapshot, VirtualKeyPrefix};
use base64::Engine;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use subtle::ConstantTimeEq;
use uuid::Uuid;

const DUMMY_HASH: [u8; 32] = [0xA5; 32];

#[derive(Clone, Debug)]
pub struct AuthenticatedKey {
    pub org_id: Uuid,
    pub team_id: Uuid,
    pub project_id: Uuid,
    /// Projects this key may call, in grant order. Always includes `project_id`.
    pub project_ids: Vec<Uuid>,
    pub key_id: String,
    pub allowlist: Option<Vec<String>>,
}

struct KeyMaterial {
    prefix: VirtualKeyPrefix,
    secret_hash: [u8; 32],
    org_id: Uuid,
    team_id: Uuid,
    project_id: Uuid,
    project_ids: Vec<Uuid>,
    key_id: String,
    allowlist: Option<Vec<String>>,
    expires_at_unix: Option<i64>,
}

pub struct KeyIndex {
    map: HashMap<[u8; 16], KeyMaterial>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeyIndexError {
    KeyId,
    SecretHash,
    Duplicate,
    UnknownProject,
    Scope,
    Prefix,
}

impl KeyIndexError {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::KeyId => "key id is not 16 bytes of standard base64",
            Self::SecretHash => "secret hash is not 32 bytes of standard base64",
            Self::Duplicate => "duplicate key id",
            Self::UnknownProject => "key project is missing",
            Self::Scope => "key org or team does not match the project",
            Self::Prefix => "key prefix does not match the project environment",
        }
    }
}

impl KeyIndex {
    pub fn empty() -> Self {
        Self {
            map: HashMap::new(),
        }
    }

    pub fn enforces(&self) -> bool {
        !self.map.is_empty()
    }

    pub fn from_snapshot(snapshot: &Snapshot) -> Result<Self, KeyIndexError> {
        let mut map = HashMap::new();
        for key in &snapshot.keys {
            let id = decode_standard(&key.key_id_b64, 16).ok_or(KeyIndexError::KeyId)?;
            let mut id_bytes = [0u8; 16];
            id_bytes.copy_from_slice(&id);
            let hash =
                decode_standard(&key.secret_hash_b64, 32).ok_or(KeyIndexError::SecretHash)?;
            let mut secret_hash = [0u8; 32];
            secret_hash.copy_from_slice(&hash);
            let project = snapshot
                .projects
                .iter()
                .find(|project| project.id == key.project_id)
                .ok_or(KeyIndexError::UnknownProject)?;
            if project.org_id != key.org_id || project.team_id != key.team_id {
                return Err(KeyIndexError::Scope);
            }
            let expected = match project.environment {
                ProjectEnvironment::Production => VirtualKeyPrefix::IhkLive,
                ProjectEnvironment::Development => VirtualKeyPrefix::IhkTest,
            };
            if key.prefix != expected {
                return Err(KeyIndexError::Prefix);
            }
            if key.project_ids.is_empty() || key.project_ids[0] != key.project_id {
                return Err(KeyIndexError::Scope);
            }
            let project_ids = key.project_ids.clone();
            for project_id in &project_ids {
                let granted = snapshot
                    .projects
                    .iter()
                    .find(|item| item.id == *project_id)
                    .ok_or(KeyIndexError::UnknownProject)?;
                if granted.org_id != key.org_id {
                    return Err(KeyIndexError::Scope);
                }
                let granted_prefix = match granted.environment {
                    ProjectEnvironment::Production => VirtualKeyPrefix::IhkLive,
                    ProjectEnvironment::Development => VirtualKeyPrefix::IhkTest,
                };
                if key.prefix != granted_prefix {
                    return Err(KeyIndexError::Prefix);
                }
            }
            let material = KeyMaterial {
                prefix: key.prefix,
                secret_hash,
                org_id: key.org_id,
                team_id: key.team_id,
                project_id: key.project_id,
                project_ids,
                key_id: key.key_id_b64.clone().into(),
                allowlist: key.model_allowlist.clone(),
                expires_at_unix: key.expires_at.map(|stamp| stamp.timestamp()),
            };
            if map.insert(id_bytes, material).is_some() {
                return Err(KeyIndexError::Duplicate);
            }
        }
        Ok(Self { map })
    }

    /// Unknown, mismatched, expired, and `ihk_admin_` tokens all return `None`.
    /// The hash compare always runs. Callers must not tell those cases apart.
    pub fn authenticate(&self, token: &str, now_unix: i64) -> Option<AuthenticatedKey> {
        let parsed = parse_token(token);
        let (presented, stored, row) = match &parsed {
            Some(parsed) => {
                let presented = sha256(&parsed.secret);
                match self.map.get(&parsed.id) {
                    Some(row) if row.prefix == parsed.prefix => {
                        (presented, row.secret_hash, Some(row))
                    }
                    _ => (presented, DUMMY_HASH, None),
                }
            }
            None => (sha256(&[0u8; 32]), DUMMY_HASH, None),
        };
        let matches: bool = hashes_equal(&stored, &presented);
        if !matches {
            return None;
        }
        let row = row?;
        if row.expires_at_unix.is_some_and(|exp| exp <= now_unix) {
            return None;
        }
        Some(AuthenticatedKey {
            org_id: row.org_id,
            team_id: row.team_id,
            project_id: row.project_id,
            project_ids: row.project_ids.clone(),
            key_id: row.key_id.clone(),
            allowlist: row.allowlist.clone(),
        })
    }
}

pub fn hashes_equal(stored: &[u8; 32], presented: &[u8; 32]) -> bool {
    stored.ct_eq(presented).into()
}

pub fn secret_hash_b64(secret: &[u8; 32]) -> String {
    base64::engine::general_purpose::STANDARD.encode(sha256(secret))
}

pub fn key_id_b64(id: &[u8; 16]) -> String {
    base64::engine::general_purpose::STANDARD.encode(id)
}

fn sha256(bytes: &[u8]) -> [u8; 32] {
    let digest = Sha256::digest(bytes);
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

struct ParsedToken {
    prefix: VirtualKeyPrefix,
    id: [u8; 16],
    secret: [u8; 32],
}

fn parse_token(token: &str) -> Option<ParsedToken> {
    let (prefix, rest) = if let Some(rest) = token.strip_prefix("ihk_live_") {
        (VirtualKeyPrefix::IhkLive, rest)
    } else {
        let rest = token.strip_prefix("ihk_test_")?;
        (VirtualKeyPrefix::IhkTest, rest)
    };
    let (id_text, secret_text) = rest.split_once('_')?;
    if secret_text.contains('_') {
        return None;
    }
    let id_raw = decode_base32(id_text)?;
    let secret_raw = decode_base32(secret_text)?;
    if id_raw.len() != 16 || secret_raw.len() != 32 {
        return None;
    }
    let mut id = [0u8; 16];
    let mut secret = [0u8; 32];
    id.copy_from_slice(&id_raw);
    secret.copy_from_slice(&secret_raw);
    Some(ParsedToken { prefix, id, secret })
}

fn decode_standard(text: &str, len: usize) -> Option<Vec<u8>> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(text)
        .ok()?;
    if bytes.len() == len {
        Some(bytes)
    } else {
        None
    }
}

fn decode_base32(input: &str) -> Option<Vec<u8>> {
    if input.is_empty() || !input.is_ascii() {
        return None;
    }
    let mut bits: u32 = 0;
    let mut nbits: u32 = 0;
    let mut out = Vec::with_capacity(input.len() * 5 / 8);
    for byte in input.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a',
            b'2'..=b'7' => byte - b'2' + 26,
            _ => return None,
        };
        bits = (bits << 5) | u32::from(value);
        nbits += 5;
        if nbits >= 8 {
            nbits -= 8;
            out.push((bits >> nbits) as u8);
            bits &= (1 << nbits) - 1;
        }
    }
    if nbits > 0 && bits != 0 {
        return None;
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: [u8; 16], secret: [u8; 32], expires_at_unix: Option<i64>) -> KeyIndex {
        let mut map = HashMap::new();
        map.insert(
            id,
            KeyMaterial {
                prefix: VirtualKeyPrefix::IhkTest,
                secret_hash: sha256(&secret),
                org_id: Uuid::from_u128(1),
                team_id: Uuid::from_u128(2),
                project_id: Uuid::from_u128(3),
                project_ids: vec![Uuid::from_u128(3)],
                key_id: "key".into(),
                allowlist: Some(vec!["fixture-model".to_string()]),
                expires_at_unix,
            },
        );
        KeyIndex { map }
    }

    fn token(prefix: &str, id: &[u8; 16], secret: &[u8; 32]) -> String {
        format!("{prefix}{}_{}", encode_base32(id), encode_base32(secret))
    }

    fn encode_base32(data: &[u8]) -> String {
        const ALPH: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
        let mut bits: u32 = 0;
        let mut nbits: u32 = 0;
        let mut out = String::new();
        for byte in data {
            bits = (bits << 8) | u32::from(*byte);
            nbits += 8;
            while nbits >= 5 {
                nbits -= 5;
                out.push(ALPH[(bits >> nbits) as usize] as char);
                bits &= (1 << nbits) - 1;
            }
        }
        if nbits > 0 {
            out.push(ALPH[(bits << (5 - nbits)) as usize] as char);
        }
        out
    }

    #[test]
    fn base32_matches_the_rfc_vectors() {
        assert_eq!(decode_base32("MY").unwrap(), b"f");
        assert_eq!(decode_base32("MZXQ").unwrap(), b"fo");
        assert_eq!(decode_base32("MZXW6").unwrap(), b"foo");
        assert_eq!(decode_base32("MZXW6YQ").unwrap(), b"foob");
        assert_eq!(decode_base32("MZXW6YTB").unwrap(), b"fooba");
        assert_eq!(decode_base32("MZXW6YTBOI").unwrap(), b"foobar");
        assert_eq!(encode_base32(b"foobar"), "MZXW6YTBOI");
    }

    #[test]
    fn hash_compare_accepts_only_the_same_secret() {
        let id = [0x11u8; 16];
        let secret = [0x22u8; 32];
        let index = row(id, secret, None);
        let ok = index
            .authenticate(&token("ihk_test_", &id, &secret), 1_700_000_000)
            .unwrap();
        assert_eq!(ok.project_id, Uuid::from_u128(3));
        assert_eq!(ok.allowlist.unwrap(), vec!["fixture-model".to_string()]);

        let mut flipped = secret;
        flipped[31] ^= 1;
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
        assert!(index
            .authenticate(&token("ihk_admin_", &id, &secret), 1_700_000_000)
            .is_none());
        assert!(hashes_equal(&sha256(&secret), &sha256(&secret)));
        assert!(!hashes_equal(&sha256(&secret), &sha256(&flipped)));
    }

    #[test]
    fn expired_key_is_rejected_after_the_compare() {
        let id = [0x11u8; 16];
        let secret = [0x22u8; 32];
        let index = row(id, secret, Some(1_000));
        assert!(index
            .authenticate(&token("ihk_test_", &id, &secret), 1_000)
            .is_none());
        assert!(index
            .authenticate(&token("ihk_test_", &id, &secret), 1_001)
            .is_none());
        let open = row(id, secret, Some(5_000));
        assert!(open
            .authenticate(&token("ihk_test_", &id, &secret), 4_999)
            .is_some());
    }

    #[test]
    fn populated_fixture_indexes_and_a_bad_prefix_does_not() {
        let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../contracts/fixtures/snapshot/populated.json");
        let raw = std::fs::read_to_string(path).unwrap();
        let snapshot: Snapshot = serde_json::from_str(&raw).unwrap();
        let index = KeyIndex::from_snapshot(&snapshot).unwrap();
        assert!(index.enforces());
        let mut bad: serde_json::Value = serde_json::from_str(&raw).unwrap();
        bad["keys"][0]["prefix"] = serde_json::json!("ihk_test_");
        let snapshot: Snapshot = serde_json::from_value(bad).unwrap();
        assert!(matches!(
            KeyIndex::from_snapshot(&snapshot),
            Err(KeyIndexError::Prefix)
        ));
    }
}
