//! Object storage for opt-in redacted bodies.
//!
//! The usage task is the only writer. Bodies are sealed with `snapshot_cek`
//! before they leave the process, so the object on the wire is never
//! plaintext. Only plain HTTP endpoints are supported; confidentiality comes
//! from the envelope, not from the transport.

use crate::http::{self, HttpError};
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use uuid::Uuid;

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug)]
pub enum ObjectError {
    Http(HttpError),
    Rejected(u16),
}

pub struct ObjectStore {
    endpoint: String,
    bucket: String,
    access_key: String,
    secret_key: String,
    region: String,
    prefix: String,
}

impl ObjectStore {
    /// `None` means object storage is not configured, which makes the
    /// effective body retention mode `off` regardless of the org column.
    pub fn from_env() -> Option<Self> {
        let read = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
        Some(Self {
            endpoint: read("IH_OBJECT_STORE_URL")?
                .trim_end_matches('/')
                .to_string(),
            bucket: read("IH_OBJECT_STORE_BUCKET")?,
            access_key: read("IH_OBJECT_STORE_ACCESS_KEY")?,
            secret_key: read("IH_OBJECT_STORE_SECRET_KEY")?,
            region: read("IH_OBJECT_STORE_REGION").unwrap_or_else(|| "us-east-1".into()),
            prefix: read("IH_OBJECT_STORE_PREFIX").unwrap_or_else(|| "bodies".into()),
        })
    }

    pub fn key_for(&self, org_id: Uuid, created_at_unix: i64, request_id: Uuid) -> String {
        let day = DateTime::<Utc>::from_timestamp(created_at_unix, 0)
            .unwrap_or(DateTime::UNIX_EPOCH)
            .format("%Y%m%d");
        format!("{}/{org_id}/{day}/{request_id}.sealed", self.prefix)
    }

    pub fn put(&self, key: &str, payload: &[u8]) -> Result<(), ObjectError> {
        let url = format!("{}/{}/{}", self.endpoint, self.bucket, key);
        let now = Utc::now();
        let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let date_stamp = now.format("%Y%m%d").to_string();
        let payload_hash = hex(&Sha256::digest(payload));
        let host = http::parse(&url).map_err(ObjectError::Http)?;
        let host_header = if host.port == 80 {
            host.host.clone()
        } else {
            format!("{}:{}", host.host, host.port)
        };
        let canonical_uri = format!("/{}/{}", encode(&self.bucket), encode_path(key));
        let canonical_headers = format!(
            "host:{host_header}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n"
        );
        let signed_headers = "host;x-amz-content-sha256;x-amz-date";
        let canonical_request = format!(
            "PUT\n{canonical_uri}\n\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
        );
        let scope = format!("{date_stamp}/{}/s3/aws4_request", self.region);
        let string_to_sign = format!(
            "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
            hex(&Sha256::digest(canonical_request.as_bytes()))
        );
        let signature = hex(&sign(
            &self.secret_key,
            &date_stamp,
            &self.region,
            &string_to_sign,
        ));
        let authorization = format!(
            "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
            self.access_key
        );
        let headers = vec![
            ("x-amz-date".to_string(), amz_date),
            ("x-amz-content-sha256".to_string(), payload_hash),
            ("authorization".to_string(), authorization),
            (
                "content-type".to_string(),
                "application/octet-stream".into(),
            ),
        ];
        match http::send(&url, "PUT", &headers, payload) {
            Ok(status) if (200..300).contains(&status) => Ok(()),
            Ok(status) => Err(ObjectError::Rejected(status)),
            Err(err) => Err(ObjectError::Http(err)),
        }
    }
}

fn sign(secret: &str, date_stamp: &str, region: &str, string_to_sign: &str) -> Vec<u8> {
    let mut key = mac(format!("AWS4{secret}").as_bytes(), date_stamp.as_bytes());
    key = mac(&key, region.as_bytes());
    key = mac(&key, b"s3");
    key = mac(&key, b"aws4_request");
    mac(&key, string_to_sign.as_bytes())
}

fn mac(key: &[u8], message: &[u8]) -> Vec<u8> {
    let mut hasher = HmacSha256::new_from_slice(key).expect("hmac accepts any key length");
    hasher.update(message);
    hasher.finalize().into_bytes().to_vec()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn encode_path(path: &str) -> String {
    path.split('/').map(encode).collect::<Vec<_>>().join("/")
}

fn encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn store(endpoint: &str) -> ObjectStore {
        ObjectStore {
            endpoint: endpoint.to_string(),
            bucket: "ih-bodies".into(),
            access_key: "AKIAEXAMPLE".into(),
            secret_key: "secret".into(),
            region: "us-east-1".into(),
            prefix: "bodies".into(),
        }
    }

    #[test]
    fn the_key_carries_the_org_and_the_day() {
        let key = store("http://127.0.0.1:9000").key_for(
            Uuid::from_u128(1),
            1_700_000_000,
            Uuid::from_u128(2),
        );
        assert_eq!(
            key,
            "bodies/00000000-0000-0000-0000-000000000001/20231114/00000000-0000-0000-0000-000000000002.sealed"
        );
    }

    #[test]
    fn a_put_signs_the_request_and_sends_the_sealed_bytes() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut raw = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                let read = stream.read(&mut chunk).unwrap();
                if read == 0 {
                    break;
                }
                raw.extend_from_slice(&chunk[..read]);
                if raw
                    .windows(4)
                    .filter(|window| *window == b"\r\n\r\n")
                    .count()
                    == 1
                {
                    let head_len = raw
                        .windows(4)
                        .position(|window| window == b"\r\n\r\n")
                        .unwrap()
                        + 4;
                    let length: usize = String::from_utf8_lossy(&raw[..head_len])
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length: "))
                        .and_then(|value| value.trim().parse().ok())
                        .unwrap();
                    if raw.len() >= head_len + length {
                        break;
                    }
                }
            }
            let _ = stream
                .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
            String::from_utf8_lossy(&raw).to_string()
        });
        let store = store(&format!("http://{addr}"));
        store.put("bodies/a/b.sealed", b"sealed-bytes").unwrap();
        let seen = handle.join().unwrap();
        let lower = seen.to_ascii_lowercase();
        assert!(seen.starts_with("PUT /ih-bodies/bodies/a/b.sealed HTTP/1.1\r\n"));
        assert!(lower.contains("authorization: aws4-hmac-sha256 credential=akiaexample/"));
        assert!(lower.contains("signedheaders=host;x-amz-content-sha256;x-amz-date"));
        assert!(seen.ends_with("sealed-bytes"));
    }

    #[test]
    fn a_rejected_put_is_an_error() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            // The whole request is drained first. Closing with unread bytes
            // resets the connection and the client would never see the status.
            let mut raw = Vec::new();
            let mut chunk = [0u8; 1024];
            loop {
                let read = stream.read(&mut chunk).unwrap();
                if read == 0 {
                    break;
                }
                raw.extend_from_slice(&chunk[..read]);
                let Some(head_len) = raw.windows(4).position(|window| window == b"\r\n\r\n") else {
                    continue;
                };
                let length: usize = String::from_utf8_lossy(&raw[..head_len])
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length: "))
                    .and_then(|value| value.trim().parse().ok())
                    .unwrap_or(0);
                if raw.len() >= head_len + 4 + length {
                    break;
                }
            }
            let _ = stream.write_all(
                b"HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
            );
        });
        let store = store(&format!("http://{addr}"));
        assert!(matches!(
            store.put("bodies/a/b.sealed", b"x"),
            Err(ObjectError::Rejected(403))
        ));
    }
}
