//! Data-plane server. Bench mode proxies OpenAI chat and Anthropic Messages
//! to one upstream. `GET /healthz` does not check that upstream.

mod body;
mod config;
mod http;
mod metrics;
mod objects;
mod otel;
mod pool;
mod redact;
mod redis_lease;
mod router;
mod routes;
mod server;
mod snapshot;
mod usage;
mod vertex_auth;

pub use config::{prepare, try_publish_bytes, validate_binds, BootError, Config, State};
pub use metrics::p99_upper_bound;

use std::sync::Arc;

/// Bind both listeners and serve `config`. Tests and `main` share this.
pub async fn serve_with(
    public: tokio::net::TcpListener,
    admin: tokio::net::TcpListener,
    config: Config,
) -> io::Result<()> {
    let state = prepare(config).map_err(|err| io::Error::other(err.to_string()))?;
    serve_state(public, admin, state).await
}

/// Serve an already prepared process. A later `try_publish_bytes` swaps the snapshot.
pub async fn serve_state(
    public: tokio::net::TcpListener,
    admin: tokio::net::TcpListener,
    state: Arc<State>,
) -> io::Result<()> {
    server::serve(public, admin, state).await
}

use base64::Engine;
use std::fmt;
use std::io;
use std::path::Path;

const MASTER_KEY_LEN: usize = 32;

/// 32-byte master key. `Debug` and `Display` do not include the bytes.
pub struct MasterKey(#[allow(dead_code)] [u8; MASTER_KEY_LEN]);

impl fmt::Debug for MasterKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("MasterKey([redacted])")
    }
}

impl MasterKey {
    pub(crate) fn expose(&self) -> &[u8; 32] {
        &self.0
    }
}

impl fmt::Display for MasterKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("MasterKey([redacted])")
    }
}

#[derive(Debug)]
pub enum MasterKeyError {
    Missing,
    Io(io::Error),
    Mode,
    Encoding,
    Length,
}

impl fmt::Display for MasterKeyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Missing => f.write_str("IH_MASTER_KEY_FILE is required"),
            Self::Io(err) => write!(f, "IH_MASTER_KEY_FILE could not be read: {err}"),
            Self::Mode => f.write_str("IH_MASTER_KEY_FILE mode must be 0600"),
            Self::Encoding => f.write_str("IH_MASTER_KEY_FILE is not valid base64"),
            Self::Length => f.write_str("IH_MASTER_KEY must be 32 bytes"),
        }
    }
}

impl std::error::Error for MasterKeyError {}

/// Read `IH_MASTER_KEY_FILE`. The file mode must be exactly `0600`.
pub fn load_master_key_from_env() -> Result<MasterKey, MasterKeyError> {
    let path = std::env::var("IH_MASTER_KEY_FILE").map_err(|_| MasterKeyError::Missing)?;
    load_master_key(Path::new(&path))
}

pub fn load_master_key(path: &Path) -> Result<MasterKey, MasterKeyError> {
    let meta = std::fs::metadata(path).map_err(MasterKeyError::Io)?;
    let mode = std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o777;
    if mode != 0o600 {
        return Err(MasterKeyError::Mode);
    }
    let text = std::fs::read_to_string(path).map_err(MasterKeyError::Io)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(text.trim())
        .map_err(|_| MasterKeyError::Encoding)?;
    let key: [u8; MASTER_KEY_LEN] = bytes.try_into().map_err(|_| MasterKeyError::Length)?;
    Ok(MasterKey(key))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn write_key(dir: &std::path::Path, contents: &str, mode: u32) -> std::path::PathBuf {
        let path = dir.join("master.key");
        std::fs::write(&path, contents).unwrap();
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(mode);
        std::fs::set_permissions(&path, perms).unwrap();
        path
    }

    #[test]
    fn master_key_requires_mode_0600_and_redacts_debug() {
        let dir = std::env::temp_dir().join(format!("ih-master-key-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let encoded = base64::engine::general_purpose::STANDARD.encode([0x11; 32]);
        let path = write_key(&dir, &format!("{encoded}\n"), 0o600);
        let key = load_master_key(&path).unwrap();
        let rendered = format!("{key:?} {key}");
        assert_eq!(rendered, "MasterKey([redacted]) MasterKey([redacted])");
        assert!(!rendered.contains(&encoded));

        let loose = write_key(&dir, &encoded, 0o644);
        assert!(matches!(load_master_key(&loose), Err(MasterKeyError::Mode)));
        let short = write_key(
            &dir,
            &base64::engine::general_purpose::STANDARD.encode([0x11; 16]),
            0o600,
        );
        assert!(matches!(
            load_master_key(&short),
            Err(MasterKeyError::Length)
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn healthz_ok_and_get_chat_is_not_the_route() {
        let dir = std::env::temp_dir().join(format!("ih-gw-{}-health", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let encoded = base64::engine::general_purpose::STANDARD.encode([0x22; 32]);
        let path = write_key(&dir, &encoded, 0o600);
        let key = load_master_key(&path).unwrap();
        let config = Config::process_only(key);
        let public = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let admin = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let public_addr = public.local_addr().unwrap();
        let admin_addr = admin.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = serve_with(public, admin, config).await;
        });

        let ok = http_get(public_addr, "/healthz").await;
        assert!(ok.contains("200"));
        assert!(ok.contains(r#"{"status":"ok"}"#));

        let missing = http_get(public_addr, "/v1/chat/completions").await;
        assert!(missing.contains("404"));
        assert!(!missing.contains(r#"{"status":"ok"}"#));

        let ready = http_get(admin_addr, "/readyz").await;
        assert!(ready.contains("503"));
        assert!(ready.contains("gateway_not_ready"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    async fn http_get(addr: std::net::SocketAddr, path: &str) -> String {
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let request =
            format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).await.unwrap();
        String::from_utf8(buf).unwrap()
    }
}
