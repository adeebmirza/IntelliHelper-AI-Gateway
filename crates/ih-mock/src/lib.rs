//! Scripted OpenAI-compatible upstream. Tests and `ih-load` are the callers.

use bytes::Bytes;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Instant;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

#[derive(Clone)]
pub enum Script {
    /// Status and body, `Content-Length`, one response.
    Bytes { status: u16, body: Bytes },
    /// Read the request, then never send headers.
    StallHeaders,
    /// Read the request, then reset the socket.
    RstBeforeHeaders,
    /// 200, first body, then a second body, then a clean close.
    AfterChunk { first: Bytes, rest: Bytes },
    /// First connection uses `first_status`. Later connections use 200 and `body`.
    StatusThenOk { first_status: u16, body: Bytes },
    /// Headers, then write until the client goes away.
    Drip,
    /// One chunk, flushed, then a TCP reset.
    ChunkThenReset { first: Bytes },
}

pub struct Mock {
    pub connections: AtomicUsize,
    pub active: AtomicUsize,
    pub header_at: Mutex<Vec<Instant>>,
    pub disconnect_at: Mutex<Option<Instant>>,
    pub requests: Mutex<Vec<Recorded>>,
    seen: AtomicU64,
}

pub struct Recorded {
    pub head: String,
    pub body: Vec<u8>,
}

impl Mock {
    pub fn new() -> Self {
        Self {
            connections: AtomicUsize::new(0),
            active: AtomicUsize::new(0),
            header_at: Mutex::new(Vec::new()),
            disconnect_at: Mutex::new(None),
            requests: Mutex::new(Vec::new()),
            seen: AtomicU64::new(0),
        }
    }

    pub fn connection_count(&self) -> usize {
        self.connections.load(Ordering::Relaxed)
    }

    pub fn active(&self) -> usize {
        self.active.load(Ordering::Relaxed)
    }
}

impl Default for Mock {
    fn default() -> Self {
        Self::new()
    }
}

pub async fn serve(listener: TcpListener, script: Script, mock: std::sync::Arc<Mock>) {
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            break;
        };
        let script = script.clone();
        let mock = std::sync::Arc::clone(&mock);
        tokio::spawn(async move {
            mock.connections.fetch_add(1, Ordering::Relaxed);
            mock.active.fetch_add(1, Ordering::Relaxed);
            let index = mock.seen.fetch_add(1, Ordering::Relaxed);
            let _ = handle(stream, script, &mock, index).await;
            mock.active.fetch_sub(1, Ordering::Relaxed);
        });
    }
}

async fn handle(
    mut stream: TcpStream,
    script: Script,
    mock: &Mock,
    index: u64,
) -> std::io::Result<()> {
    loop {
        let (head, body) = match read_request(&mut stream).await {
            Ok(read) => read,
            Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(()),
            Err(err) => return Err(err),
        };
        let close = connection_close(&head);
        mock.header_at.lock().expect("headers").push(Instant::now());
        mock.requests
            .lock()
            .expect("requests")
            .push(Recorded { head, body });
        match &script {
            Script::Bytes { status, body } => write_fixed(&mut stream, *status, body).await?,
            Script::StatusThenOk { first_status, body } => {
                let status = if index == 0 { *first_status } else { 200 };
                write_fixed(&mut stream, status, body).await?;
            }
            Script::StallHeaders => {
                let mut buf = [0u8; 1];
                let _ = stream.read(&mut buf).await;
                return Ok(());
            }
            Script::RstBeforeHeaders => {
                let _ = socket2::SockRef::from(&stream)
                    .set_linger(Some(std::time::Duration::from_secs(0)));
                drop(stream);
                return Ok(());
            }
            Script::AfterChunk { first, rest } => {
                write_chunked(&mut stream, &[first.as_ref(), rest.as_ref()]).await?;
                return Ok(());
            }
            Script::ChunkThenReset { first } => {
                let header = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
                stream.write_all(header).await?;
                let chunk = format!("{:x}\r\n", first.len());
                stream.write_all(chunk.as_bytes()).await?;
                stream.write_all(first).await?;
                stream.write_all(b"\r\n").await?;
                stream.flush().await?;
                let _ = socket2::SockRef::from(&stream)
                    .set_linger(Some(std::time::Duration::from_secs(0)));
                drop(stream);
                return Ok(());
            }
            Script::Drip => {
                let header = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
                stream.write_all(header).await?;
                let chunk = b"8\r\ndata: hi\n\r\n";
                loop {
                    if stream.write_all(chunk).await.is_err() {
                        *mock.disconnect_at.lock().expect("disconnect") = Some(Instant::now());
                        break;
                    }
                }
                return Ok(());
            }
        }
        if close || !keeps_alive(&script) {
            return Ok(());
        }
    }
}

fn keeps_alive(script: &Script) -> bool {
    matches!(script, Script::Bytes { .. } | Script::StatusThenOk { .. })
}

fn connection_close(head: &str) -> bool {
    for line in head.lines() {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        if name.trim().eq_ignore_ascii_case("connection") {
            return value
                .split(',')
                .any(|part| part.trim().eq_ignore_ascii_case("close"));
        }
    }
    false
}

async fn write_chunked(stream: &mut TcpStream, parts: &[&[u8]]) -> std::io::Result<()> {
    let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
    stream.write_all(head.as_bytes()).await?;
    for part in parts {
        let chunk = format!("{:x}\r\n", part.len());
        stream.write_all(chunk.as_bytes()).await?;
        stream.write_all(part).await?;
        stream.write_all(b"\r\n").await?;
    }
    stream.write_all(b"0\r\n\r\n").await?;
    stream.flush().await
}

async fn write_fixed(stream: &mut TcpStream, status: u16, body: &[u8]) -> std::io::Result<()> {
    let reason = if status == 200 { "OK" } else { "ERR" };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body).await?;
    stream.flush().await
}

async fn read_request(stream: &mut TcpStream) -> std::io::Result<(String, Vec<u8>)> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 1024];
    let header_end;
    loop {
        let n = stream.read(&mut tmp).await?;
        if n == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "request",
            ));
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|window| window == b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
        if buf.len() > 64 * 1024 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "headers",
            ));
        }
    }
    let head = String::from_utf8_lossy(&buf[..header_end]).into_owned();
    let length = content_length(&head).unwrap_or(0);
    let end = header_end + length;
    while buf.len() < end {
        let n = stream.read(&mut tmp).await?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    if buf.len() < end {
        return Err(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            "body",
        ));
    }
    if buf.len() > end {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "pipelined bytes",
        ));
    }
    let body = buf[header_end..end].to_vec();
    Ok((head, body))
}

fn content_length(head: &str) -> Option<usize> {
    for line in head.lines() {
        let line = line.trim();
        if let Some(value) = line.split_once(':') {
            if value.0.eq_ignore_ascii_case("content-length") {
                return value.1.trim().parse().ok();
            }
        }
    }
    None
}
