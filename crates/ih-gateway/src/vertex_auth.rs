//! Vertex AI bearer tokens.
//!
//! An access token stored on the credential is sent as-is. A service-account
//! JSON key is exchanged at `oauth2.googleapis.com` for a cloud-platform token.
//! The token host is fixed. Resolved addresses that are not public are refused.

use crate::config::{rustls_config, TokenCache};
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use ih_core::{CredentialProvider, SecretString};
use ring::rand::SystemRandom;
use ring::signature::{RsaKeyPair, RSA_PKCS1_SHA256};
use rustls::pki_types::ServerName;
use std::io::{Read, Write};
use std::net::{IpAddr, TcpStream, ToSocketAddrs};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const TOKEN_HOST: &str = "oauth2.googleapis.com";
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const SCOPE: &str = "https://www.googleapis.com/auth/cloud-platform";

pub async fn upstream_bearer(
    provider: CredentialProvider,
    stored: &SecretString,
    cache: &Mutex<TokenCache>,
) -> Result<SecretString, ()> {
    if provider != CredentialProvider::VertexAi || !stored.expose().trim_start().starts_with('{') {
        return Ok(stored.clone());
    }
    let gate = token_flight(cache);
    let _held = gate.lock().await;
    let now = std::time::Instant::now();
    if let Some(hit) = cache
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .fresh(now)
    {
        return Ok(hit);
    }
    let secret = stored.expose().to_string();
    let (token, ttl) = tokio::task::spawn_blocking(move || exchange(&secret))
        .await
        .map_err(|_| ())??;
    let bearer = SecretString::new(token);
    cache
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .store(bearer.clone(), ttl, now);
    Ok(bearer)
}

fn token_flight(cache: &Mutex<TokenCache>) -> Arc<tokio::sync::Mutex<()>> {
    use std::collections::HashMap;
    use std::sync::OnceLock;
    static FLIGHTS: OnceLock<Mutex<HashMap<usize, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    let flights = FLIGHTS.get_or_init(|| Mutex::new(HashMap::new()));
    let key = cache as *const Mutex<TokenCache> as usize;
    let mut guard = flights.lock().unwrap_or_else(|err| err.into_inner());
    if guard.len() > 1024 {
        guard.clear();
    }
    guard
        .entry(key)
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

fn exchange(secret: &str) -> Result<(String, Duration), ()> {
    let account: serde_json::Value = serde_json::from_str(secret).map_err(|_| ())?;
    let kind = account
        .get("type")
        .and_then(|value| value.as_str())
        .ok_or(())?;
    if kind != "service_account" {
        return Err(());
    }
    if let Some(uri) = account.get("token_uri").and_then(|value| value.as_str()) {
        if uri != TOKEN_URL {
            return Err(());
        }
    }
    let email = account
        .get("client_email")
        .and_then(|value| value.as_str())
        .ok_or(())?;
    let private_key = account
        .get("private_key")
        .and_then(|value| value.as_str())
        .ok_or(())?;
    if !email.contains('@') || !private_key.contains("BEGIN PRIVATE KEY") {
        return Err(());
    }
    let assertion = sign_assertion(email, private_key)?;
    let body =
        format!("grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion={assertion}");
    let response = post_token(&body)?;
    let parsed: serde_json::Value = serde_json::from_str(&response).map_err(|_| ())?;
    let token = parsed
        .get("access_token")
        .and_then(|value| value.as_str())
        .ok_or(())?;
    if token.is_empty() {
        return Err(());
    }
    let seconds = parsed
        .get("expires_in")
        .and_then(|value| value.as_u64())
        .unwrap_or(3600)
        .clamp(60, 3600);
    Ok((token.to_string(), Duration::from_secs(seconds)))
}

fn sign_assertion(email: &str, pem: &str) -> Result<String, ()> {
    let der = pkcs8_der(pem)?;
    let key = RsaKeyPair::from_pkcs8(&der).map_err(|_| ())?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| ())?
        .as_secs();
    let header = b64(br#"{"alg":"RS256","typ":"JWT"}"#);
    let payload = serde_json::json!({
        "iss": email,
        "scope": SCOPE,
        "aud": TOKEN_URL,
        "iat": now,
        "exp": now + 3600,
    });
    let payload = b64(payload.to_string().as_bytes());
    let signing_input = format!("{header}.{payload}");
    let mut signature = vec![0u8; key.public().modulus_len()];
    key.sign(
        &RSA_PKCS1_SHA256,
        &SystemRandom::new(),
        signing_input.as_bytes(),
        &mut signature,
    )
    .map_err(|_| ())?;
    Ok(format!("{signing_input}.{}", b64(&signature)))
}

fn pkcs8_der(pem: &str) -> Result<Vec<u8>, ()> {
    let body: String = pem
        .lines()
        .filter(|line| !line.starts_with('-'))
        .collect::<Vec<_>>()
        .join("");
    STANDARD.decode(body.trim()).map_err(|_| ())
}

fn b64(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

fn post_token(body: &str) -> Result<String, ()> {
    let addr = public_token_addr()?;
    let mut tcp = TcpStream::connect_timeout(&addr, Duration::from_secs(5)).map_err(|_| ())?;
    tcp.set_read_timeout(Some(Duration::from_secs(10))).ok();
    tcp.set_write_timeout(Some(Duration::from_secs(10))).ok();
    let config = rustls_config()?;
    let name = ServerName::try_from(TOKEN_HOST).map_err(|_| ())?;
    let mut tls = rustls::ClientConnection::new(Arc::new(config), name).map_err(|_| ())?;
    let mut stream = rustls::Stream::new(&mut tls, &mut tcp);
    let request = format!(
        "POST /token HTTP/1.1\r\nHost: {TOKEN_HOST}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(request.as_bytes()).map_err(|_| ())?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(|_| ())?;
    let (status, body) = crate::http::decode_response(&raw).ok_or(())?;
    if status != 200 {
        return Err(());
    }
    String::from_utf8(body).map_err(|_| ())
}

fn public_token_addr() -> Result<std::net::SocketAddr, ()> {
    let mut found = None;
    for addr in (TOKEN_HOST, 443).to_socket_addrs().map_err(|_| ())? {
        if !blocked(addr.ip()) {
            found = Some(addr);
            break;
        }
    }
    found.ok_or(())
}

fn v4_blocked(value: std::net::Ipv4Addr) -> bool {
    let octets = value.octets();
    let cgnat = octets[0] == 100 && (octets[1] & 0xc0) == 64;
    cgnat
        || value.is_private()
        || value.is_loopback()
        || value.is_link_local()
        || value.is_broadcast()
        || value.is_documentation()
        || value.is_unspecified()
        || value.is_multicast()
}

fn blocked(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(value) => v4_blocked(value),
        IpAddr::V6(value) => {
            if value.to_ipv4_mapped().is_some() {
                return true;
            }
            value.is_loopback()
                || value.is_unspecified()
                || value.is_multicast()
                || value.is_unique_local()
                || (value.segments()[0] & 0xffc0) == 0xfe80
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_token_addresses_are_blocked() {
        assert!(blocked("10.1.2.3".parse().unwrap()));
        assert!(blocked("127.0.0.1".parse().unwrap()));
        assert!(blocked("169.254.1.1".parse().unwrap()));
        assert!(blocked("100.64.0.1".parse().unwrap()));
        assert!(blocked("::ffff:127.0.0.1".parse().unwrap()));
        assert!(blocked("::ffff:8.8.8.8".parse().unwrap()));
        assert!(!blocked("8.8.8.8".parse().unwrap()));
    }

    #[test]
    fn a_service_account_pem_without_pkcs8_does_not_sign() {
        let err = sign_assertion("sa@example.iam.gserviceaccount.com", "not a key");
        assert!(err.is_err());
    }
}
