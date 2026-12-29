//! One HTTP/1.1 pool per deployment. The socket dials `pinned` and never
//! resolves DNS. See `docs/adr/0004-http1-pool.md`.

use crate::config::UpstreamTarget;
use bytes::Bytes;
use rustls::pki_types::ServerName;
use rustls::ClientConfig;
use std::io::{self, ErrorKind};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::timeout;

const HEADER_CAP: usize = 16 * 1024;
const CHUNK: usize = 16 * 1024;
const MAX_CHUNK: usize = 8 * 1024 * 1024;

pub struct Pool {
    pinned: SocketAddr,
    tls: bool,
    server_name: String,
    tls_config: Option<Arc<ClientConfig>>,
    connect_timeout: Duration,
    max_idle: usize,
    idle_timeout: Duration,
    idle: Mutex<Vec<Idle>>,
    idle_count: AtomicUsize,
}

struct Idle {
    conn: Conn,
    since: Instant,
}

enum Io {
    Plain(TcpStream),
    Tls(Box<tokio_rustls::client::TlsStream<TcpStream>>),
}

pub struct Conn {
    io: Io,
    buf: Vec<u8>,
}

impl Conn {
    /// Leftover bytes mean the next request would parse the previous body.
    pub(crate) fn buf_empty(&self) -> bool {
        self.buf.is_empty()
    }
}

#[derive(Clone, Copy)]
pub enum BodyMode {
    Length(u64),
    Chunked,
    Close,
}

pub enum Buffered {
    Fits(Bytes),
    Overflow(Bytes),
}

pub struct OpenUpstream {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub overhead: Duration,
    pub ttfb: Duration,
    /// `None` when the upstream body is empty and the socket was released.
    pub conn: Option<Conn>,
    pub mode: BodyMode,
    pub reusable: bool,
}

#[derive(Debug)]
pub enum UpstreamError {
    Timeout,
    Io,
}

impl Pool {
    pub fn new(
        pinned: SocketAddr,
        tls: bool,
        server_name: String,
        tls_config: Option<Arc<ClientConfig>>,
        connect_timeout: Duration,
        max_idle: usize,
        idle_timeout: Duration,
    ) -> Self {
        Self {
            pinned,
            tls,
            server_name,
            tls_config,
            connect_timeout,
            max_idle,
            idle_timeout,
            idle: Mutex::new(Vec::new()),
            idle_count: AtomicUsize::new(0),
        }
    }

    pub fn idle_count(&self) -> usize {
        self.idle_count.load(Ordering::Relaxed)
    }

    pub async fn send(
        self: &Arc<Self>,
        header_block: &[u8],
        body: &[u8],
        started: Instant,
        ttfb_timeout: Duration,
        deadline: Instant,
    ) -> Result<OpenUpstream, UpstreamError> {
        let mut conn = self.checkout().await?;
        let overhead = write_request(&mut conn, header_block, body, started, deadline).await?;
        let header_wait = ttfb_timeout.min(deadline.saturating_duration_since(Instant::now()));
        let parsed = match timeout(header_wait, conn.read_head()).await {
            Ok(Ok(parsed)) => parsed,
            Ok(Err(_)) => return Err(UpstreamError::Io),
            Err(_) => return Err(UpstreamError::Timeout),
        };
        let ttfb = started.elapsed();
        Ok(OpenUpstream {
            status: parsed.status,
            headers: parsed.headers,
            overhead,
            ttfb,
            mode: parsed.mode,
            reusable: parsed.reusable,
            conn: Some(conn),
        })
    }

    async fn checkout(&self) -> Result<Conn, UpstreamError> {
        if let Some(conn) = self.pop_idle() {
            return Ok(conn);
        }
        let dial = dial(
            self.pinned,
            self.tls,
            &self.server_name,
            self.tls_config.clone(),
        );
        match timeout(self.connect_timeout, dial).await {
            Ok(Ok(conn)) => Ok(conn),
            Ok(Err(_)) => Err(UpstreamError::Io),
            Err(_) => Err(UpstreamError::Timeout),
        }
    }

    fn pop_idle(&self) -> Option<Conn> {
        let mut idle = self.idle.lock().unwrap_or_else(|err| err.into_inner());
        while let Some(item) = idle.pop() {
            self.idle_count.fetch_sub(1, Ordering::Relaxed);
            if item.since.elapsed() < self.idle_timeout {
                return Some(item.conn);
            }
        }
        None
    }

    pub fn release(&self, conn: Conn) {
        let mut idle = self.idle.lock().unwrap_or_else(|err| err.into_inner());
        if idle.len() >= self.max_idle {
            return;
        }
        idle.push(Idle {
            conn,
            since: Instant::now(),
        });
        self.idle_count.fetch_add(1, Ordering::Relaxed);
    }
}

struct Head {
    status: u16,
    headers: Vec<(String, String)>,
    mode: BodyMode,
    reusable: bool,
}

async fn write_request(
    conn: &mut Conn,
    header_block: &[u8],
    body: &[u8],
    started: Instant,
    deadline: Instant,
) -> Result<Duration, UpstreamError> {
    let write = async {
        conn.write_all(header_block).await?;
        conn.flush().await?;
        let overhead = started.elapsed();
        conn.write_all(body).await?;
        conn.flush().await?;
        Ok::<Duration, io::Error>(overhead)
    };
    match timeout(deadline.saturating_duration_since(Instant::now()), write).await {
        Ok(Ok(overhead)) => Ok(overhead),
        Ok(Err(_)) => Err(UpstreamError::Io),
        Err(_) => Err(UpstreamError::Timeout),
    }
}

async fn dial(
    pinned: SocketAddr,
    tls: bool,
    server_name: &str,
    config: Option<Arc<ClientConfig>>,
) -> io::Result<Conn> {
    let stream = TcpStream::connect(pinned).await?;
    stream.set_nodelay(true)?;
    if !tls {
        return Ok(Conn {
            io: Io::Plain(stream),
            buf: Vec::new(),
        });
    }
    let config = config.ok_or_else(|| io::Error::new(ErrorKind::InvalidInput, "tls"))?;
    let name = ServerName::try_from(server_name.to_string())
        .map_err(|_| io::Error::new(ErrorKind::InvalidInput, "server name"))?;
    let connector = tokio_rustls::TlsConnector::from(config);
    let tls = connector.connect(name, stream).await?;
    Ok(Conn {
        io: Io::Tls(Box::new(tls)),
        buf: Vec::new(),
    })
}

impl Conn {
    async fn write_all(&mut self, bytes: &[u8]) -> io::Result<()> {
        match &mut self.io {
            Io::Plain(stream) => stream.write_all(bytes).await,
            Io::Tls(stream) => stream.write_all(bytes).await,
        }
    }

    async fn flush(&mut self) -> io::Result<()> {
        match &mut self.io {
            Io::Plain(stream) => stream.flush().await,
            Io::Tls(stream) => stream.flush().await,
        }
    }

    pub async fn read_some(&mut self, dest: &mut [u8]) -> io::Result<usize> {
        if !self.buf.is_empty() {
            let n = dest.len().min(self.buf.len());
            dest[..n].copy_from_slice(&self.buf[..n]);
            self.buf.drain(..n);
            return Ok(n);
        }
        match &mut self.io {
            Io::Plain(stream) => stream.read(dest).await,
            Io::Tls(stream) => stream.read(dest).await,
        }
    }

    pub async fn read_exact_bytes(&mut self, n: usize) -> io::Result<Bytes> {
        let mut out = vec![0u8; n];
        let mut filled = 0;
        while filled < n {
            let got = self.read_some(&mut out[filled..]).await?;
            if got == 0 {
                return Err(io::Error::new(ErrorKind::UnexpectedEof, "body"));
            }
            filled += got;
        }
        Ok(Bytes::from(out))
    }

    async fn read_head(&mut self) -> io::Result<Head> {
        loop {
            if let Some(end) = find_sep(&self.buf) {
                let raw: Vec<u8> = self.buf.drain(..end + 4).collect();
                return parse_head(&raw);
            }
            if self.buf.len() > HEADER_CAP {
                return Err(io::Error::new(ErrorKind::InvalidData, "headers"));
            }
            let mut tmp = [0u8; 1024];
            let n = match &mut self.io {
                Io::Plain(stream) => stream.read(&mut tmp).await?,
                Io::Tls(stream) => stream.read(&mut tmp).await?,
            };
            if n == 0 {
                return Err(io::Error::new(ErrorKind::UnexpectedEof, "headers"));
            }
            self.buf.extend_from_slice(&tmp[..n]);
        }
    }

    /// Read a retryable error body until `cap` or EOF.
    /// One read can pass the cap by a single chunk. The caller commits on `Overflow`.
    pub async fn buffer_error(
        &mut self,
        mode: &mut BodyMode,
        cap: usize,
        idle: Duration,
        deadline: Instant,
    ) -> Result<Buffered, UpstreamError> {
        if let BodyMode::Length(len) = *mode {
            if len > cap as u64 {
                return Ok(Buffered::Overflow(Bytes::new()));
            }
        }
        let mut got = Vec::new();
        loop {
            if Instant::now() >= deadline {
                return Err(UpstreamError::Timeout);
            }
            let wait = idle.min(deadline.saturating_duration_since(Instant::now()));
            match timeout(wait, self.next_data(mode)).await {
                Err(_) => return Err(UpstreamError::Timeout),
                Ok(Err(_)) => return Err(UpstreamError::Io),
                Ok(Ok(None)) => return Ok(Buffered::Fits(Bytes::from(got))),
                Ok(Ok(Some(chunk))) => {
                    got.extend_from_slice(&chunk);
                    if got.len() > cap {
                        return Ok(Buffered::Overflow(Bytes::from(got)));
                    }
                }
            }
        }
    }

    pub async fn next_data(&mut self, mode: &mut BodyMode) -> io::Result<Option<Bytes>> {
        match mode {
            BodyMode::Length(0) => Ok(None),
            BodyMode::Length(left) => {
                let take = (*left as usize).min(CHUNK);
                let bytes = self.read_exact_bytes(take).await?;
                *left -= take as u64;
                Ok(Some(bytes))
            }
            BodyMode::Close => {
                let mut tmp = [0u8; CHUNK];
                let n = self.read_some(&mut tmp).await?;
                if n == 0 {
                    Ok(None)
                } else {
                    Ok(Some(Bytes::copy_from_slice(&tmp[..n])))
                }
            }
            BodyMode::Chunked => self.next_chunk().await,
        }
    }

    async fn next_chunk(&mut self) -> io::Result<Option<Bytes>> {
        let line = self.read_line().await?;
        let size_token = line.split(|byte| *byte == b';').next().unwrap_or(&line);
        let size = parse_hex(size_token)?;
        if size > MAX_CHUNK {
            return Err(io::Error::new(ErrorKind::InvalidData, "chunk"));
        }
        if size == 0 {
            loop {
                let trailer = self.read_line().await?;
                if trailer.is_empty() {
                    break;
                }
            }
            return Ok(None);
        }
        let data = self.read_exact_bytes(size).await?;
        let crlf = self.read_exact_bytes(2).await?;
        if &crlf[..] != b"\r\n" {
            return Err(io::Error::new(ErrorKind::InvalidData, "chunk"));
        }
        Ok(Some(data))
    }

    async fn read_line(&mut self) -> io::Result<Vec<u8>> {
        loop {
            if let Some(pos) = find_crlf(&self.buf) {
                let line = self.buf.drain(..pos).collect();
                self.buf.drain(..2);
                return Ok(line);
            }
            if self.buf.len() > HEADER_CAP {
                return Err(io::Error::new(ErrorKind::InvalidData, "line"));
            }
            let mut tmp = [0u8; 256];
            let n = match &mut self.io {
                Io::Plain(stream) => stream.read(&mut tmp).await?,
                Io::Tls(stream) => stream.read(&mut tmp).await?,
            };
            if n == 0 {
                return Err(io::Error::new(ErrorKind::UnexpectedEof, "line"));
            }
            self.buf.extend_from_slice(&tmp[..n]);
        }
    }
}

fn parse_head(raw: &[u8]) -> io::Result<Head> {
    let text =
        std::str::from_utf8(raw).map_err(|_| io::Error::new(ErrorKind::InvalidData, "utf8"))?;
    let mut lines = text.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| io::Error::new(ErrorKind::InvalidData, "status"))?;
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .ok_or_else(|| io::Error::new(ErrorKind::InvalidData, "status"))?
        .parse()
        .map_err(|_| io::Error::new(ErrorKind::InvalidData, "status"))?;
    let mut headers = Vec::new();
    let mut length = None;
    let mut chunked = false;
    let mut close = false;
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((name, value)) = line.split_once(':') else {
            return Err(io::Error::new(ErrorKind::InvalidData, "header"));
        };
        let name = name.trim().to_ascii_lowercase();
        let value = value.trim();
        match name.as_str() {
            "content-length" => {
                let parsed = value
                    .parse::<u64>()
                    .map_err(|_| io::Error::new(ErrorKind::InvalidData, "length"))?;
                if let Some(existing) = length {
                    if existing != parsed {
                        return Err(io::Error::new(ErrorKind::InvalidData, "length"));
                    }
                }
                length = Some(parsed);
            }
            "transfer-encoding" if value.to_ascii_lowercase().contains("chunked") => {
                chunked = true;
            }
            "connection" if value.to_ascii_lowercase().contains("close") => {
                close = true;
            }
            _ => {}
        }
        headers.push((name, value.to_string()));
    }
    if chunked && length.is_some() {
        return Err(io::Error::new(ErrorKind::InvalidData, "smuggle"));
    }
    let (mode, reusable) = if chunked {
        (BodyMode::Chunked, !close)
    } else if let Some(length) = length {
        (BodyMode::Length(length), !close)
    } else {
        (BodyMode::Close, false)
    };
    Ok(Head {
        status,
        headers,
        mode,
        reusable,
    })
}

fn parse_hex(bytes: &[u8]) -> io::Result<usize> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| io::Error::new(ErrorKind::InvalidData, "chunk"))?
        .trim();
    if text.is_empty() {
        return Err(io::Error::new(ErrorKind::InvalidData, "chunk"));
    }
    usize::from_str_radix(text, 16).map_err(|_| io::Error::new(ErrorKind::InvalidData, "chunk"))
}

fn find_sep(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|window| window == b"\r\n\r\n")
}

fn find_crlf(buf: &[u8]) -> Option<usize> {
    buf.windows(2).position(|window| window == b"\r\n")
}

/// Pool a connection only after its body was fully consumed.
pub fn release_complete(pool: &Pool, conn: Conn, reusable: bool) {
    if reusable && conn.buf_empty() {
        pool.release(conn);
    }
}

pub fn request_head(
    target: &UpstreamTarget,
    method: &str,
    path: &str,
    headers: &[(String, String)],
    body_len: usize,
) -> Vec<u8> {
    let mut head = format!(
        "{method} {path} HTTP/1.1\r\nHost: {}\r\nContent-Length: {body_len}\r\nConnection: keep-alive\r\nAccept-Encoding: identity\r\n",
        target.host_header
    );
    for (name, value) in headers {
        head.push_str(name);
        head.push_str(": ");
        head.push_str(value);
        head.push_str("\r\n");
    }
    head.push_str("\r\n");
    head.into_bytes()
}
