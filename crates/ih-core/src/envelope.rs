//! Snapshot wire format shared with the control plane.
//!
//! `snapshot_cek = HKDF-SHA256(IH_MASTER_KEY, salt="ih-snapshot-v1", info="snapshot-cek-v1")`.
//! AAD is `schema_major || schema_minor || revision`, big-endian. The magic is not in the AAD.

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use hkdf::Hkdf;
use sha2::Sha256;

pub const MAGIC: u32 = 0x4948_5331;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SnapshotBlob {
    pub major: u16,
    pub minor: u16,
    pub revision: u64,
    pub json: Vec<u8>,
}

pub fn seal_snapshot(
    master: &[u8; 32],
    major: u16,
    minor: u16,
    revision: u64,
    nonce: &[u8; 12],
    plain: &[u8],
) -> Vec<u8> {
    let cipher = Aes256Gcm::new_from_slice(&snapshot_cek(master)).expect("32-byte key");
    let aad = aad(major, minor, revision);
    let body = cipher
        .encrypt(
            Nonce::from_slice(nonce),
            Payload {
                msg: plain,
                aad: &aad,
            },
        )
        .expect("aes-gcm encrypt");
    let mut out = Vec::with_capacity(28 + body.len());
    out.extend_from_slice(&MAGIC.to_be_bytes());
    out.extend_from_slice(&major.to_be_bytes());
    out.extend_from_slice(&minor.to_be_bytes());
    out.extend_from_slice(&revision.to_be_bytes());
    out.extend_from_slice(nonce);
    out.extend_from_slice(&body);
    out
}

#[derive(Debug)]
pub struct SnapshotOpenError;

pub fn open_snapshot(master: &[u8; 32], blob: &[u8]) -> Result<SnapshotBlob, SnapshotOpenError> {
    if blob.len() < 28 + 16 {
        return Err(SnapshotOpenError);
    }
    let magic = u32::from_be_bytes(blob[0..4].try_into().unwrap());
    if magic != MAGIC {
        return Err(SnapshotOpenError);
    }
    let major = u16::from_be_bytes(blob[4..6].try_into().unwrap());
    let minor = u16::from_be_bytes(blob[6..8].try_into().unwrap());
    let revision = u64::from_be_bytes(blob[8..16].try_into().unwrap());
    let nonce: [u8; 12] = blob[16..28].try_into().unwrap();
    let cipher = Aes256Gcm::new_from_slice(&snapshot_cek(master)).expect("32-byte key");
    let aad = aad(major, minor, revision);
    let json = cipher
        .decrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &blob[28..],
                aad: &aad,
            },
        )
        .map_err(|_| SnapshotOpenError)?;
    Ok(SnapshotBlob {
        major,
        minor,
        revision,
        json,
    })
}

fn snapshot_cek(master: &[u8; 32]) -> [u8; 32] {
    let hk = Hkdf::<Sha256>::new(Some(b"ih-snapshot-v1"), master);
    let mut okm = [0u8; 32];
    hk.expand(b"snapshot-cek-v1", &mut okm)
        .expect("hkdf length");
    okm
}

fn aad(major: u16, minor: u16, revision: u64) -> [u8; 12] {
    let mut out = [0u8; 12];
    out[0..2].copy_from_slice(&major.to_be_bytes());
    out[2..4].copy_from_slice(&minor.to_be_bytes());
    out[4..12].copy_from_slice(&revision.to_be_bytes());
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_and_bad_tag() {
        let master = [0x11; 32];
        let nonce = [0x22; 12];
        let blob = seal_snapshot(&master, 1, 0, 4, &nonce, br#"{"ok":true}"#);
        let opened = open_snapshot(&master, &blob).unwrap();
        assert_eq!(opened.major, 1);
        assert_eq!(opened.revision, 4);
        assert_eq!(opened.json, br#"{"ok":true}"#);
        assert!(!blob.windows(11).any(|window| window == br#"{"ok":true}"#));
        let mut tampered = blob.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 0x01;
        assert!(open_snapshot(&master, &tampered).is_err());
        assert!(open_snapshot(&[0x33; 32], &blob).is_err());
    }
}
