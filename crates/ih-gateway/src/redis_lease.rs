//! Lease-task Redis client. The request path never touches it.
//!
//! `IH_REDIS_URL` is `redis://` or `rediss://`. `IH_REDIS_TLS_INSECURE=1`
//! accepts the compose certificate. Grants use the design's Lua script so a
//! replica cannot admit past the shared counter.

use ih_core::{Store, StoreDown};
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, ClientConnection, RootCertStore, StreamOwned};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::Arc;
use std::time::Duration;

const GRANT: &str = "\
local used = tonumber(redis.call('GET', KEYS[1]) or '0')
local grant = tonumber(ARGV[2])
local room = tonumber(ARGV[1]) - used
if room <= 0 then return 0 end
if grant > room then grant = room end
local existed = redis.call('EXISTS', KEYS[1])
redis.call('INCRBY', KEYS[1], grant)
if existed == 0 then redis.call('EXPIRE', KEYS[1], ARGV[3]) end
return grant
";

const ADD: &str = "\
local next = redis.call('INCRBY', KEYS[1], ARGV[1])
if redis.call('TTL', KEYS[1]) < 0 then
  if redis.call('EXPIRE', KEYS[1], ARGV[2]) == 0 then
    return redis.error_reply('expire failed')
  end
end
return next
";

pub struct RedisStore {
    url: RedisUrl,
    insecure: bool,
    conn: Option<Conn>,
}

struct RedisUrl {
    tls: bool,
    host: String,
    port: u16,
    username: Option<String>,
    password: Option<String>,
    db: i64,
}

enum Conn {
    Plain(TcpStream),
    Tls(Box<StreamOwned<ClientConnection, TcpStream>>),
}

impl Read for Conn {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Conn::Plain(stream) => stream.read(buf),
            Conn::Tls(stream) => stream.read(buf),
        }
    }
}

impl Write for Conn {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Conn::Plain(stream) => stream.write(buf),
            Conn::Tls(stream) => stream.write(buf),
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Conn::Plain(stream) => stream.flush(),
            Conn::Tls(stream) => stream.flush(),
        }
    }
}

impl RedisStore {
    pub fn from_env() -> Result<Self, ()> {
        let raw = std::env::var("IH_REDIS_URL").map_err(|_| ())?;
        let url = parse_redis_url(&raw)?;
        let insecure = std::env::var("IH_REDIS_TLS_INSECURE").ok().as_deref() == Some("1");
        Ok(Self {
            url,
            insecure,
            conn: None,
        })
    }

    fn roundtrip(&mut self, parts: &[&[u8]]) -> Result<Reply, StoreDown> {
        self.exchange_retry(parts, true)
    }

    /// A lost reply must not run a mutating command twice.
    fn roundtrip_once(&mut self, parts: &[&[u8]]) -> Result<Reply, StoreDown> {
        self.exchange_retry(parts, false)
    }

    fn exchange_retry(&mut self, parts: &[&[u8]], replay: bool) -> Result<Reply, StoreDown> {
        if self.conn.is_none() {
            self.connect()?;
        }
        match self.exchange(parts) {
            Ok(reply) => Ok(reply),
            Err(_) if replay => {
                self.conn = None;
                self.connect()?;
                self.exchange(parts)
            }
            Err(_) => {
                self.conn = None;
                Err(StoreDown)
            }
        }
    }

    fn exchange(&mut self, parts: &[&[u8]]) -> Result<Reply, StoreDown> {
        self.write_command(parts)?;
        self.read_reply()
    }

    fn connect(&mut self) -> Result<(), StoreDown> {
        let addr = (self.url.host.as_str(), self.url.port)
            .to_socket_addrs_first()
            .map_err(|_| StoreDown)?;
        let tcp =
            TcpStream::connect_timeout(&addr, Duration::from_millis(500)).map_err(|_| StoreDown)?;
        tcp.set_read_timeout(Some(Duration::from_millis(500)))
            .map_err(|_| StoreDown)?;
        tcp.set_write_timeout(Some(Duration::from_millis(500)))
            .map_err(|_| StoreDown)?;
        self.conn = Some(if self.url.tls {
            Conn::Tls(Box::new(tls_stream(tcp, &self.url.host, self.insecure)?))
        } else {
            Conn::Plain(tcp)
        });
        if self.url.username.is_some() || self.url.password.is_some() {
            let user = self.url.username.clone();
            let password = self.url.password.clone();
            let reply = match (user.as_deref(), password.as_deref()) {
                (Some(user), Some(password)) => {
                    self.exchange(&[b"AUTH", user.as_bytes(), password.as_bytes()])?
                }
                (None, Some(password)) => self.exchange(&[b"AUTH", password.as_bytes()])?,
                (Some(user), None) => self.exchange(&[b"AUTH", user.as_bytes()])?,
                (None, None) => unreachable!("auth is set"),
            };
            if matches!(reply, Reply::Err) {
                self.conn = None;
                return Err(StoreDown);
            }
        }
        if self.url.db != 0 {
            let db = self.url.db.to_string();
            let reply = self.exchange(&[b"SELECT", db.as_bytes()])?;
            if matches!(reply, Reply::Err) {
                self.conn = None;
                return Err(StoreDown);
            }
        }
        Ok(())
    }

    fn write_command(&mut self, parts: &[&[u8]]) -> Result<(), StoreDown> {
        let conn = self.conn.as_mut().ok_or(StoreDown)?;
        write!(conn, "*{}\r\n", parts.len()).map_err(|_| StoreDown)?;
        for part in parts {
            write!(conn, "${}\r\n", part.len()).map_err(|_| StoreDown)?;
            conn.write_all(part).map_err(|_| StoreDown)?;
            conn.write_all(b"\r\n").map_err(|_| StoreDown)?;
        }
        conn.flush().map_err(|_| StoreDown)
    }

    fn read_reply(&mut self) -> Result<Reply, StoreDown> {
        let conn = self.conn.as_mut().ok_or(StoreDown)?;
        read_reply(conn)
    }

    fn integer(&mut self, parts: &[&[u8]], replay: bool) -> Result<i64, StoreDown> {
        match self.exchange_retry(parts, replay)? {
            Reply::Int(value) => Ok(value),
            Reply::Bulk(Some(bytes)) => {
                let text = std::str::from_utf8(&bytes).map_err(|_| StoreDown)?;
                text.parse().map_err(|_| StoreDown)
            }
            Reply::Bulk(None) => Ok(0),
            _ => Err(StoreDown),
        }
    }
}

impl Store for RedisStore {
    fn grant(
        &mut self,
        key: &str,
        limit: u64,
        requested: u64,
        ttl_secs: u64,
    ) -> Result<u64, StoreDown> {
        let limit = limit.to_string();
        let requested = requested.to_string();
        let ttl = ttl_secs.to_string();
        let value = self.integer(
            &[
                b"EVAL",
                GRANT.as_bytes(),
                b"1",
                key.as_bytes(),
                limit.as_bytes(),
                requested.as_bytes(),
                ttl.as_bytes(),
            ],
            false,
        )?;
        Ok(value.max(0) as u64)
    }

    fn add(&mut self, key: &str, delta: i64, ttl_secs: u64) -> Result<u64, StoreDown> {
        let delta = delta.to_string();
        let ttl = ttl_secs.to_string();
        let next = self.integer(
            &[
                b"EVAL",
                ADD.as_bytes(),
                b"1",
                key.as_bytes(),
                delta.as_bytes(),
                ttl.as_bytes(),
            ],
            false,
        )?;
        Ok(next.max(0) as u64)
    }

    fn get(&mut self, key: &str) -> Result<u64, StoreDown> {
        match self.roundtrip(&[b"GET", key.as_bytes()])? {
            Reply::Bulk(Some(bytes)) => {
                let text = std::str::from_utf8(&bytes).map_err(|_| StoreDown)?;
                text.parse().map_err(|_| StoreDown)
            }
            Reply::Bulk(None) => Ok(0),
            _ => Err(StoreDown),
        }
    }

    fn exists(&mut self, key: &str) -> Result<bool, StoreDown> {
        Ok(self.integer(&[b"EXISTS", key.as_bytes()], true)? == 1)
    }

    fn setnx(&mut self, key: &str, value: u64, ttl_secs: u64) -> Result<bool, StoreDown> {
        let value = value.to_string();
        let ttl = ttl_secs.to_string();
        match self.roundtrip_once(&[
            b"SET",
            key.as_bytes(),
            value.as_bytes(),
            b"NX",
            b"EX",
            ttl.as_bytes(),
        ])? {
            Reply::Bulk(Some(_)) | Reply::Simple => Ok(true),
            Reply::Bulk(None) => Ok(false),
            _ => Err(StoreDown),
        }
    }
}

enum Reply {
    Simple,
    Err,
    Int(i64),
    Bulk(Option<Vec<u8>>),
}

fn read_reply(conn: &mut Conn) -> Result<Reply, StoreDown> {
    let line = read_line(conn)?;
    let prefix = *line.first().ok_or(StoreDown)?;
    let rest = &line[1..];
    match prefix {
        b'+' => Ok(Reply::Simple),
        b'-' => Ok(Reply::Err),
        b':' => {
            let text = std::str::from_utf8(rest).map_err(|_| StoreDown)?;
            Ok(Reply::Int(text.parse().map_err(|_| StoreDown)?))
        }
        b'$' => {
            let text = std::str::from_utf8(rest).map_err(|_| StoreDown)?;
            let size: i64 = text.parse().map_err(|_| StoreDown)?;
            if size < 0 {
                return Ok(Reply::Bulk(None));
            }
            if size > 1024 * 1024 {
                return Err(StoreDown);
            }
            let mut body = vec![0u8; size as usize];
            conn.read_exact(&mut body).map_err(|_| StoreDown)?;
            let mut crlf = [0u8; 2];
            conn.read_exact(&mut crlf).map_err(|_| StoreDown)?;
            Ok(Reply::Bulk(Some(body)))
        }
        _ => Err(StoreDown),
    }
}

fn read_line(conn: &mut Conn) -> Result<Vec<u8>, StoreDown> {
    let mut line = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        if conn.read(&mut byte).map_err(|_| StoreDown)? == 0 {
            return Err(StoreDown);
        }
        if byte[0] == b'\n' {
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            return Ok(line);
        }
        if line.len() > 1024 * 1024 {
            return Err(StoreDown);
        }
        line.push(byte[0]);
    }
}

fn tls_stream(
    tcp: TcpStream,
    host: &str,
    insecure: bool,
) -> Result<StreamOwned<ClientConnection, TcpStream>, StoreDown> {
    let config = if insecure {
        insecure_config()?
    } else {
        verified_config()?
    };
    let name = ServerName::try_from(host.to_string()).map_err(|_| StoreDown)?;
    let connection = ClientConnection::new(Arc::new(config), name).map_err(|_| StoreDown)?;
    Ok(StreamOwned::new(connection, tcp))
}

#[allow(deprecated)] // ring has no post-quantum suite; aws-lc is not the Phase 1 provider.
fn ring_provider() -> rustls::crypto::CryptoProvider {
    rustls::crypto::ring::default_provider()
}

fn verified_config() -> Result<ClientConfig, StoreDown> {
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let provider = ring_provider();
    ClientConfig::builder_with_provider(Arc::new(provider))
        .with_protocol_versions(&[&rustls::version::TLS12, &rustls::version::TLS13])
        .map_err(|_| StoreDown)?
        .with_root_certificates(roots)
        .with_no_client_auth()
        .pipe(Ok)
}

fn insecure_config() -> Result<ClientConfig, StoreDown> {
    let provider = ring_provider();
    ClientConfig::builder_with_provider(Arc::new(provider))
        .with_protocol_versions(&[&rustls::version::TLS12, &rustls::version::TLS13])
        .map_err(|_| StoreDown)?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(SkipVerify))
        .with_no_client_auth()
        .pipe(Ok)
}

trait Pipe {
    fn pipe<T>(self, f: impl FnOnce(Self) -> T) -> T
    where
        Self: Sized,
    {
        f(self)
    }
}
impl<T> Pipe for T {}

#[derive(Debug)]
struct SkipVerify;

impl rustls::client::danger::ServerCertVerifier for SkipVerify {
    fn verify_server_cert(
        &self,
        _end_entity: &rustls::pki_types::CertificateDer<'_>,
        _intermediates: &[rustls::pki_types::CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &ring_provider().signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &ring_provider().signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        ring_provider()
            .signature_verification_algorithms
            .supported_schemes()
    }
}

trait FirstAddr {
    fn to_socket_addrs_first(&self) -> std::io::Result<std::net::SocketAddr>;
}

impl FirstAddr for (&str, u16) {
    fn to_socket_addrs_first(&self) -> std::io::Result<std::net::SocketAddr> {
        use std::net::ToSocketAddrs;
        self.to_socket_addrs()?
            .next()
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "redis address"))
    }
}

fn parse_redis_url(raw: &str) -> Result<RedisUrl, ()> {
    let (tls, rest) = if let Some(rest) = raw.strip_prefix("rediss://") {
        (true, rest)
    } else if let Some(rest) = raw.strip_prefix("redis://") {
        (false, rest)
    } else {
        return Err(());
    };
    let (authority, db) = match rest.split_once('/') {
        Some((authority, db)) => {
            let db = db.split('?').next().unwrap_or(db);
            let db = if db.is_empty() {
                0
            } else {
                db.parse().map_err(|_| ())?
            };
            (authority, db)
        }
        None => (rest.split('?').next().unwrap_or(rest), 0),
    };
    if authority.is_empty() {
        return Err(());
    }
    let (userinfo, hostport) = match authority.rsplit_once('@') {
        Some((userinfo, hostport)) => (Some(userinfo), hostport),
        None => (None, authority),
    };
    let (username, password) = match userinfo {
        Some(info) => match info.split_once(':') {
            Some((user, password)) => (
                if user.is_empty() {
                    None
                } else {
                    Some(user.to_string())
                },
                if password.is_empty() {
                    None
                } else {
                    Some(password.to_string())
                },
            ),
            None => (
                None,
                if info.is_empty() {
                    None
                } else {
                    Some(info.to_string())
                },
            ),
        },
        None => (None, None),
    };
    let (host, port) = if let Some(host) = hostport.strip_prefix('[') {
        let (host, rest) = host.split_once(']').ok_or(())?;
        let port = rest
            .strip_prefix(':')
            .map(|port| port.parse().map_err(|_| ()))
            .transpose()?
            .unwrap_or(if tls { 6380 } else { 6379 });
        (host.to_string(), port)
    } else {
        match hostport.rsplit_once(':') {
            Some((host, port)) => (host.to_string(), port.parse().map_err(|_| ())?),
            None => (hostport.to_string(), if tls { 6380 } else { 6379 }),
        }
    };
    if host.is_empty() {
        return Err(());
    }
    Ok(RedisUrl {
        tls,
        host,
        port,
        username,
        password,
        db,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redis_urls_keep_the_password_host_and_db() {
        let url = parse_redis_url("redis://:secret@127.0.0.1:6379/2").unwrap();
        assert!(!url.tls);
        assert_eq!(url.username, None);
        assert_eq!(url.password.as_deref(), Some("secret"));
        assert_eq!(url.host, "127.0.0.1");
        let acl = parse_redis_url("redis://app:secret@cache.internal/0").unwrap();
        assert_eq!(acl.username.as_deref(), Some("app"));
        assert_eq!(acl.password.as_deref(), Some("secret"));
        assert_eq!(url.port, 6379);
        assert_eq!(url.db, 2);
        let tls = parse_redis_url("rediss://cache.internal").unwrap();
        assert!(tls.tls);
        assert_eq!(tls.port, 6380);
        assert!(parse_redis_url("http://cache").is_err());
    }
}
