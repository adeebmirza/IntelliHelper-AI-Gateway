//! Process config. Bench mode loads one upstream from the environment.
//! `IH_SNAPSHOT_PATH` loads a plaintext snapshot only when `IH_SNAPSHOT_DEV=1`
//! and the file mode is `0600`. That file's keys are the virtual keys.

use crate::pool::Pool;
use crate::MasterKey;
use ih_core::{
    Capability, Credential, CredentialProvider, Deployment, DeploymentFamily, KeyIndex,
    Organization, OrganizationRequestBodyRetention, Project, ProjectEnvironment, Route,
    RouteStrategy, RouteTarget, SecretString, Snapshot, SnapshotSchemaMajor, Team, CONNECT_TIMEOUT,
    INTER_CHUNK_IDLE, POOL_IDLE_PER_DEPLOYMENT, POOL_IDLE_TIMEOUT, TOTAL_DEADLINE, TTFB_TIMEOUT,
};
use ih_providers_anthropic::AnthropicAdapter;
use ih_providers_openai::OpenAiAdapter;
use rustls::ClientConfig;
use rustls::RootCertStore;
use sha2::{Digest, Sha256};
use std::fmt;
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::num::NonZeroU64;
use std::path::Path;
use std::sync::atomic::AtomicUsize;
use std::sync::Arc;
use std::time::Duration;
use subtle::ConstantTimeEq;
use uuid::Uuid;

pub struct KeyHash([u8; 32]);

impl KeyHash {
    pub fn new(secret: &str) -> Self {
        let digest = Sha256::digest(secret.as_bytes());
        let mut bytes = [0u8; 32];
        bytes.copy_from_slice(&digest);
        Self(bytes)
    }

    pub fn matches(&self, presented: &str) -> bool {
        let digest = Sha256::digest(presented.as_bytes());
        self.0.ct_eq(digest.as_slice()).into()
    }
}

impl fmt::Debug for KeyHash {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("KeyHash([redacted])")
    }
}

pub struct UpstreamTarget {
    pub server_name: String,
    pub host_header: String,
    pub pinned: SocketAddr,
    pub tls: bool,
    /// Credential base path. The adapter appends the family suffix.
    pub base_path: String,
    pub api_key: SecretString,
    pub deployment_id: String,
    pub connect_timeout: Duration,
    pub ttfb_timeout: Duration,
    pub idle_timeout: Duration,
    pub total_timeout: Duration,
    pub tls_config: Option<Arc<ClientConfig>>,
}

pub struct State {
    pub snapshot: Option<Arc<Snapshot>>,
    pub upstream: Option<Arc<UpstreamTarget>>,
    pub pool: Option<Arc<Pool>>,
    pub gateway_key: Option<KeyHash>,
    pub keys: KeyIndex,
    pub openai: Option<OpenAiAdapter>,
    pub anthropic: Option<AnthropicAdapter>,
    pub metrics: Arc<crate::metrics::Metrics>,
    pub inflight: Arc<AtomicUsize>,
    #[allow(dead_code)]
    master: MasterKey,
}

pub struct Config {
    pub public_bind: SocketAddr,
    pub admin_bind: SocketAddr,
    pub gateway_key: Option<KeyHash>,
    pub snapshot: Option<Snapshot>,
    pub upstream: Option<UpstreamTarget>,
    master: MasterKey,
}

#[derive(Debug)]
pub enum BootError {
    BenchNonLoopback,
    AdminNonLoopback,
    UpstreamRequired,
    UpstreamUrl(&'static str),
    Resolve,
    Tls,
    Timeout,
    SnapshotDev,
    SnapshotMode,
    SnapshotIo,
    Snapshot,
    SnapshotKeys(&'static str),
}

impl fmt::Display for BootError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::BenchNonLoopback => f.write_str("IH_BENCH_OPEN refuses a non-loopback bind"),
            Self::AdminNonLoopback => f.write_str("admin bind must be loopback"),
            Self::UpstreamRequired => {
                f.write_str("IH_UPSTREAM_BASE_URL and IH_UPSTREAM_API_KEY are required")
            }
            Self::UpstreamUrl(msg) => write!(f, "IH_UPSTREAM_BASE_URL is invalid: {msg}"),
            Self::Resolve => f.write_str("IH_UPSTREAM_BASE_URL did not resolve"),
            Self::Tls => f.write_str("upstream TLS config failed"),
            Self::Timeout => f.write_str("timeout must be at least 1 ms"),
            Self::SnapshotDev => f.write_str("IH_SNAPSHOT_PATH requires IH_SNAPSHOT_DEV=1"),
            Self::SnapshotMode => f.write_str("IH_SNAPSHOT_PATH mode must be 0600"),
            Self::SnapshotIo => f.write_str("IH_SNAPSHOT_PATH could not be read"),
            Self::Snapshot => f.write_str("IH_SNAPSHOT_PATH is not a snapshot"),
            Self::SnapshotKeys(msg) => write!(f, "IH_SNAPSHOT_PATH keys are invalid: {msg}"),
        }
    }
}

impl std::error::Error for BootError {}

pub fn validate_binds(
    bench_open: bool,
    public_bind: SocketAddr,
    admin_bind: SocketAddr,
) -> Result<(), BootError> {
    if !admin_bind.ip().is_loopback() {
        return Err(BootError::AdminNonLoopback);
    }
    if bench_open && !public_bind.ip().is_loopback() {
        return Err(BootError::BenchNonLoopback);
    }
    Ok(())
}

pub fn snapshot_is_known(snapshot: &Snapshot) -> bool {
    *snapshot.schema_major == 1
}

struct Origin {
    tls: bool,
    host: String,
    port: u16,
    base_path: String,
}

fn parse_base_url(url: &str) -> Result<Origin, BootError> {
    let (tls, rest) = if let Some(rest) = url.strip_prefix("https://") {
        (true, rest)
    } else if let Some(rest) = url.strip_prefix("http://") {
        (false, rest)
    } else {
        return Err(BootError::UpstreamUrl("scheme must be http or https"));
    };
    if rest.is_empty() {
        return Err(BootError::UpstreamUrl("missing host"));
    }
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, ""),
    };
    if authority.is_empty() || authority.contains('@') {
        return Err(BootError::UpstreamUrl("userinfo is not allowed"));
    }
    let (host, port) = split_host(authority, if tls { 443 } else { 80 })?;
    if host.is_empty() {
        return Err(BootError::UpstreamUrl("missing host"));
    }
    let base_path = path.trim_end_matches('/').to_string();
    Ok(Origin {
        tls,
        host,
        port,
        base_path,
    })
}

fn split_host(authority: &str, default_port: u16) -> Result<(String, u16), BootError> {
    if let Some(rest) = authority.strip_prefix('[') {
        let end = rest
            .find(']')
            .ok_or(BootError::UpstreamUrl("bad ipv6 host"))?;
        let host = rest[..end].to_string();
        let after = &rest[end + 1..];
        if after.is_empty() {
            return Ok((host, default_port));
        }
        let port = after
            .strip_prefix(':')
            .ok_or(BootError::UpstreamUrl("bad port"))?
            .parse()
            .map_err(|_| BootError::UpstreamUrl("bad port"))?;
        return Ok((host, port));
    }
    match authority.rsplit_once(':') {
        Some((host, port)) if !host.is_empty() && port.chars().all(|c| c.is_ascii_digit()) => {
            let port = port
                .parse()
                .map_err(|_| BootError::UpstreamUrl("bad port"))?;
            Ok((host.to_string(), port))
        }
        Some(_) => Err(BootError::UpstreamUrl("bad host")),
        None => Ok((authority.to_string(), default_port)),
    }
}

pub fn synthetic_upstream(
    base_url: &str,
    api_key: &str,
    ttfb_timeout: Duration,
    total_timeout: Duration,
) -> Result<(Snapshot, UpstreamTarget), BootError> {
    if ttfb_timeout.as_millis() == 0 || total_timeout.as_millis() == 0 {
        return Err(BootError::Timeout);
    }
    let origin = parse_base_url(base_url)?;
    let pinned = (origin.host.as_str(), origin.port)
        .to_socket_addrs()
        .map_err(|_| BootError::Resolve)?
        .next()
        .ok_or(BootError::Resolve)?;
    let tls_config = if origin.tls {
        Some(Arc::new(rustls_config().map_err(|_| BootError::Tls)?))
    } else {
        None
    };
    let org = Uuid::from_u128(1);
    let team = Uuid::from_u128(2);
    let project = Uuid::from_u128(3);
    let credential_id = Uuid::from_u128(4);
    let deployment_id = Uuid::from_u128(5);
    let compiled_at = chrono::DateTime::parse_from_rfc3339("2026-12-16T00:00:00Z")
        .expect("fixed timestamp")
        .with_timezone(&chrono::Utc);
    let snapshot = Snapshot {
        compiled_at,
        credentials: vec![Credential {
            // Shipped on the credential. The Anthropic adapter reads the field.
            anthropic_version_default: Some("2023-06-01".to_string()),
            base_url: base_url.to_string(),
            id: credential_id,
            org_id: org,
            pinned_addr: pinned.to_string(),
            provider: CredentialProvider::OpenaiCompatible,
            secret: SecretString::new(api_key.to_string()),
            server_name: origin.host.clone(),
        }],
        deployments: vec![Deployment {
            capability: Capability::TextChat,
            credential_id,
            family: DeploymentFamily::Openai,
            id: deployment_id,
            org_id: org,
            provider_model: "upstream".to_string(),
        }],
        keys: Vec::new(),
        limits: Vec::new(),
        organizations: vec![Organization {
            id: org,
            request_body_retention: OrganizationRequestBodyRetention::Off,
        }],
        prices: Vec::new(),
        projects: vec![Project {
            environment: ProjectEnvironment::Development,
            id: project,
            ip_allowlist: Vec::new(),
            org_id: org,
            team_id: team,
        }],
        revision: 1,
        routes: vec![Route {
            capability: Capability::TextChat,
            max_attempts: NonZeroU64::new(1).expect("1"),
            per_try_timeout_ms: non_zero_ms(ttfb_timeout)?,
            project_id: project,
            public_model: "upstream".to_string(),
            strategy: RouteStrategy::Priority,
            targets: vec![RouteTarget {
                deployment_id,
                position: 0,
                weight: 1,
            }],
            total_timeout_ms: non_zero_ms(total_timeout)?,
        }],
        schema_major: SnapshotSchemaMajor::try_from(1).expect("major 1"),
        schema_minor: 0,
        teams: vec![Team {
            id: team,
            org_id: org,
        }],
    };
    let upstream = UpstreamTarget {
        host_header: host_header(&origin.host, origin.port, origin.tls),
        server_name: origin.host,
        pinned,
        tls: origin.tls,
        base_path: origin.base_path,
        api_key: SecretString::new(api_key.to_string()),
        deployment_id: deployment_id.to_string(),
        connect_timeout: CONNECT_TIMEOUT,
        ttfb_timeout,
        idle_timeout: INTER_CHUNK_IDLE,
        total_timeout,
        tls_config,
    };
    Ok((snapshot, upstream))
}

fn non_zero_ms(duration: Duration) -> Result<NonZeroU64, BootError> {
    NonZeroU64::new(duration.as_millis() as u64).ok_or(BootError::Timeout)
}

fn host_header(host: &str, port: u16, tls: bool) -> String {
    let bracketed = if host.contains(':') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    let default_port = if tls { 443 } else { 80 };
    if port == default_port {
        bracketed
    } else {
        format!("{bracketed}:{port}")
    }
}

fn load_plaintext_snapshot(path: &Path, dev: bool) -> Result<Snapshot, BootError> {
    if !dev {
        return Err(BootError::SnapshotDev);
    }
    let meta = std::fs::metadata(path).map_err(|_| BootError::SnapshotIo)?;
    let mode = std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o777;
    if mode != 0o600 {
        return Err(BootError::SnapshotMode);
    }
    let bytes = std::fs::read(path).map_err(|_| BootError::SnapshotIo)?;
    let snapshot: Snapshot = serde_json::from_slice(&bytes).map_err(|_| BootError::Snapshot)?;
    KeyIndex::from_snapshot(&snapshot).map_err(|err| BootError::SnapshotKeys(err.as_str()))?;
    Ok(snapshot)
}

/// Phase 3 dials the first credential's pin. Weighted targets are Phase 4.
pub fn upstream_from_snapshot(snapshot: &Snapshot) -> Result<UpstreamTarget, BootError> {
    let credential = snapshot
        .credentials
        .first()
        .ok_or(BootError::UpstreamRequired)?;
    let origin = parse_base_url(&credential.base_url)?;
    if !origin.tls && !loopback_host(&origin.host) {
        return Err(BootError::UpstreamUrl(
            "plaintext upstream must be loopback",
        ));
    }
    let pinned = credential
        .pinned_addr
        .parse()
        .map_err(|_| BootError::UpstreamUrl("pinned_addr is not a socket address"))?;
    let (ttfb_timeout, total_timeout) = match snapshot.routes.first() {
        Some(route) => (
            Duration::from_millis(route.per_try_timeout_ms.get()),
            Duration::from_millis(route.total_timeout_ms.get()),
        ),
        None => (TTFB_TIMEOUT, TOTAL_DEADLINE),
    };
    if ttfb_timeout.as_millis() == 0 || total_timeout.as_millis() == 0 {
        return Err(BootError::Timeout);
    }
    let tls_config = if origin.tls {
        Some(Arc::new(rustls_config().map_err(|_| BootError::Tls)?))
    } else {
        None
    };
    let deployment_id = snapshot
        .deployments
        .first()
        .map(|deployment| deployment.id.to_string())
        .unwrap_or_else(|| "none".to_string());
    Ok(UpstreamTarget {
        host_header: host_header(&origin.host, origin.port, origin.tls),
        server_name: credential.server_name.clone(),
        pinned,
        tls: origin.tls,
        base_path: origin.base_path,
        api_key: credential.secret.clone(),
        deployment_id,
        connect_timeout: CONNECT_TIMEOUT,
        ttfb_timeout,
        idle_timeout: INTER_CHUNK_IDLE,
        total_timeout,
        tls_config,
    })
}

fn loopback_host(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost")
        || host.parse::<IpAddr>().is_ok_and(|addr| addr.is_loopback())
}

#[allow(deprecated)] // ring has no post-quantum suite; aws-lc is not the Phase 1 provider.
fn rustls_config() -> Result<ClientConfig, ()> {
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let provider = rustls::crypto::ring::default_provider();
    let builder = ClientConfig::builder_with_provider(Arc::new(provider))
        .with_protocol_versions(&[&rustls::version::TLS12, &rustls::version::TLS13])
        .map_err(|_| ())?;
    Ok(builder.with_root_certificates(roots).with_no_client_auth())
}

impl Config {
    /// No snapshot. `readyz` is 503 and chat is 503.
    pub fn process_only(master: MasterKey) -> Self {
        Self {
            public_bind: "127.0.0.1:0".parse().expect("loopback"),
            admin_bind: "127.0.0.1:0".parse().expect("loopback"),
            gateway_key: None,
            snapshot: None,
            upstream: None,
            master,
        }
    }

    /// Synthetic snapshot for one upstream. Used by bench mode and by tests.
    pub fn open_upstream(
        master: MasterKey,
        base_url: &str,
        api_key: &str,
        ttfb_timeout: Duration,
        total_timeout: Duration,
        gateway_key: Option<&str>,
    ) -> Result<Self, BootError> {
        let (snapshot, upstream) =
            synthetic_upstream(base_url, api_key, ttfb_timeout, total_timeout)?;
        Ok(Self {
            public_bind: "127.0.0.1:0".parse().expect("loopback"),
            admin_bind: "127.0.0.1:0".parse().expect("loopback"),
            gateway_key: gateway_key.map(KeyHash::new),
            snapshot: Some(snapshot),
            upstream: Some(upstream),
            master,
        })
    }

    /// Plaintext snapshot. `path` must be mode `0600`. Virtual keys come from the file.
    pub fn dev_file(master: MasterKey, path: &Path) -> Result<Self, BootError> {
        let snapshot = load_plaintext_snapshot(path, true)?;
        let upstream = upstream_from_snapshot(&snapshot)?;
        Ok(Self {
            public_bind: "127.0.0.1:0".parse().expect("loopback"),
            admin_bind: "127.0.0.1:0".parse().expect("loopback"),
            gateway_key: None,
            snapshot: Some(snapshot),
            upstream: Some(upstream),
            master,
        })
    }

    pub fn from_env(master: MasterKey) -> Result<Self, BootError> {
        let public_bind = parse_addr("IH_BIND", "0.0.0.0:8080")?;
        let admin_bind = parse_addr("IH_ADMIN_BIND", "127.0.0.1:8081")?;
        let bench_open = std::env::var("IH_BENCH_OPEN").ok().as_deref() == Some("1");
        validate_binds(bench_open, public_bind, admin_bind)?;
        let snapshot_path = std::env::var("IH_SNAPSHOT_PATH")
            .ok()
            .filter(|value| !value.is_empty());
        let (snapshot, upstream, gateway_key) = if let Some(path) = snapshot_path {
            let dev = std::env::var("IH_SNAPSHOT_DEV").ok().as_deref() == Some("1");
            let snapshot = load_plaintext_snapshot(Path::new(&path), dev)?;
            let upstream = upstream_from_snapshot(&snapshot)?;
            (Some(snapshot), Some(upstream), None)
        } else if bench_open {
            let base_url =
                std::env::var("IH_UPSTREAM_BASE_URL").map_err(|_| BootError::UpstreamRequired)?;
            let api_key =
                std::env::var("IH_UPSTREAM_API_KEY").map_err(|_| BootError::UpstreamRequired)?;
            if base_url.is_empty() || api_key.is_empty() {
                return Err(BootError::UpstreamRequired);
            }
            let ttfb = env_duration("IH_PER_TRY_TIMEOUT_MS", TTFB_TIMEOUT)?;
            let total = env_duration("IH_TOTAL_TIMEOUT_MS", TOTAL_DEADLINE)?;
            let built = synthetic_upstream(&base_url, &api_key, ttfb, total)?;
            (Some(built.0), Some(built.1), None)
        } else {
            let gateway_key =
                select_gateway_key(false, std::env::var("IH_GATEWAY_KEY").ok().as_deref());
            (None, None, gateway_key)
        };
        Ok(Self {
            public_bind,
            admin_bind,
            gateway_key,
            snapshot,
            upstream,
            master,
        })
    }

    pub(crate) fn into_state(self) -> State {
        let deployment = self
            .upstream
            .as_ref()
            .map(|upstream| upstream.deployment_id.clone());
        let pool = self.upstream.as_ref().map(|upstream| {
            Arc::new(Pool::new(
                upstream.pinned,
                upstream.tls,
                upstream.server_name.clone(),
                upstream.tls_config.clone(),
                upstream.connect_timeout,
                POOL_IDLE_PER_DEPLOYMENT,
                POOL_IDLE_TIMEOUT,
            ))
        });
        let version = self.snapshot.as_ref().and_then(|snapshot| {
            snapshot
                .credentials
                .first()
                .and_then(|credential| credential.anthropic_version_default.clone())
        });
        let (openai, anthropic) = match &self.upstream {
            Some(upstream) => (
                Some(OpenAiAdapter::new(upstream.api_key.clone())),
                Some(AnthropicAdapter::new(upstream.api_key.clone(), version)),
            ),
            None => (None, None),
        };
        let keys = match &self.snapshot {
            Some(snapshot) => KeyIndex::from_snapshot(snapshot).expect("snapshot keys"),
            None => KeyIndex::empty(),
        };
        State {
            snapshot: self.snapshot.map(Arc::new),
            upstream: self.upstream.map(Arc::new),
            pool,
            gateway_key: self.gateway_key,
            keys,
            openai,
            anthropic,
            metrics: Arc::new(crate::metrics::Metrics::new(deployment)),
            inflight: Arc::new(AtomicUsize::new(0)),
            master: self.master,
        }
    }
}

fn parse_addr(name: &str, default: &str) -> Result<SocketAddr, BootError> {
    let text = std::env::var(name).unwrap_or_else(|_| default.to_string());
    text.parse()
        .map_err(|_| BootError::UpstreamUrl("bind address is invalid"))
}

fn env_duration(name: &str, default: Duration) -> Result<Duration, BootError> {
    match std::env::var(name) {
        Err(_) => Ok(default),
        Ok(text) if text.is_empty() => Ok(default),
        Ok(text) => {
            let ms: u64 = text.parse().map_err(|_| BootError::Timeout)?;
            if ms == 0 {
                return Err(BootError::Timeout);
            }
            Ok(Duration::from_millis(ms))
        }
    }
}

fn select_gateway_key(bench_open: bool, secret: Option<&str>) -> Option<KeyHash> {
    if bench_open {
        None
    } else {
        secret.filter(|value| !value.is_empty()).map(KeyHash::new)
    }
}

pub fn presented_secret(headers: &hyper::HeaderMap) -> Option<String> {
    let bearer = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| {
            value
                .strip_prefix("Bearer ")
                .or_else(|| value.strip_prefix("bearer "))
        })
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    if bearer.is_some() {
        return bearer;
    }
    headers
        .get("x-api-key")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bench_mode_refuses_a_public_bind() {
        let public = "0.0.0.0:8080".parse().unwrap();
        let admin = "127.0.0.1:8081".parse().unwrap();
        assert!(matches!(
            validate_binds(true, public, admin),
            Err(BootError::BenchNonLoopback)
        ));
        let loopback = "127.0.0.1:8080".parse().unwrap();
        assert!(validate_binds(true, loopback, admin).is_ok());
    }

    #[test]
    fn admin_bind_must_be_loopback() {
        let public = "127.0.0.1:8080".parse().unwrap();
        let admin = "0.0.0.0:8081".parse().unwrap();
        assert!(matches!(
            validate_binds(false, public, admin),
            Err(BootError::AdminNonLoopback)
        ));
    }

    #[test]
    fn rejects_userinfo_and_builds_a_pinned_http_origin() {
        assert!(synthetic_upstream(
            "http://user:secret@127.0.0.1:9/v1",
            "provider-secret",
            Duration::from_millis(200),
            Duration::from_secs(5),
        )
        .is_err());
        let (snapshot, upstream) = synthetic_upstream(
            "http://127.0.0.1:9/v1",
            "provider-secret",
            Duration::from_millis(200),
            Duration::from_secs(5),
        )
        .unwrap();
        assert!(snapshot_is_known(&snapshot));
        assert_eq!(upstream.pinned, "127.0.0.1:9".parse().unwrap());
        assert_eq!(upstream.base_path, "/v1");
        assert_eq!(
            snapshot.credentials[0].anthropic_version_default.as_deref(),
            Some("2023-06-01")
        );
        assert_eq!(upstream.host_header, "127.0.0.1:9");
        assert!(!upstream.tls);
        assert_eq!(snapshot.routes[0].max_attempts.get(), 1);
        let rendered = format!("{:?}", snapshot.credentials[0].secret);
        assert_eq!(rendered, "SecretString([redacted])");
        assert!(!rendered.contains("provider-secret"));
    }

    #[test]
    fn gateway_key_compare_does_not_render_the_secret() {
        let key = KeyHash::new("client-secret");
        assert!(key.matches("client-secret"));
        assert!(!key.matches("other-secret"));
        assert_eq!(format!("{key:?}"), "KeyHash([redacted])");
        assert!(select_gateway_key(true, Some("client-secret")).is_none());
        assert!(select_gateway_key(false, Some("client-secret")).is_some());
        assert!(select_gateway_key(false, None).is_none());
    }

    #[test]
    fn plaintext_snapshot_requires_dev_and_mode_0600() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!(
            "ih-snap-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("snapshot.json");
        std::fs::write(&path, b"{}").unwrap();
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o600);
        std::fs::set_permissions(&path, perms.clone()).unwrap();
        assert!(matches!(
            load_plaintext_snapshot(&path, false),
            Err(BootError::SnapshotDev)
        ));
        perms.set_mode(0o644);
        std::fs::set_permissions(&path, perms.clone()).unwrap();
        assert!(matches!(
            load_plaintext_snapshot(&path, true),
            Err(BootError::SnapshotMode)
        ));
        perms.set_mode(0o600);
        std::fs::set_permissions(&path, perms).unwrap();
        assert!(matches!(
            load_plaintext_snapshot(&path, true),
            Err(BootError::Snapshot)
        ));
        let _ = std::fs::remove_dir_all(dir);
    }
}
