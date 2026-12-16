//! Load client for the Phase 1 overhead smoke. Raw HTTP/1.1, no SDK.

use std::io::{self, ErrorKind};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::timeout;

/// CI smoke passes when the overhead histogram `le` is strictly below this.
pub const CI_OVERHEAD_P99_SECONDS: f64 = 0.015;

const METRIC: &str = "ih_overhead_header_to_upstream_seconds";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

pub struct Plan {
    pub target: SocketAddr,
    pub metrics: SocketAddr,
    pub rps: u64,
    pub seconds: u64,
    pub concurrency: usize,
    pub body_bytes: usize,
    /// Hold one request per worker until the upstream closes. Used by the stream lab.
    pub stream: bool,
    /// Virtual key sent as `Authorization: Bearer`. Absent leaves the header off.
    pub api_key: Option<String>,
}

pub struct Report {
    pub requests: u64,
    pub ok: u64,
    pub client_errors: u64,
    pub server_errors: u64,
    pub transport_errors: u64,
    pub histogram_count: u64,
    pub p99_le: Option<f64>,
    pub elapsed_s: f64,
    pub achieved_rps: f64,
    /// Client time from request flush to the first response byte.
    pub ttfb_p50_s: Option<f64>,
    pub ttfb_p99_s: Option<f64>,
}

pub struct StreamReport {
    pub opened: u64,
    pub ok: u64,
    pub errors: u64,
}

impl Report {
    pub fn passed(&self) -> bool {
        self.requests > 0
            && self.ok == self.requests
            && self.client_errors == 0
            && self.server_errors == 0
            && self.transport_errors == 0
            && self.histogram_count == self.requests
            && self
                .p99_le
                .is_some_and(|le| le.is_finite() && le < CI_OVERHEAD_P99_SECONDS)
    }
}

pub struct Sample {
    pub count: u64,
    pub p99_le: Option<f64>,
}

/// A chat completion body of exactly `len` bytes.
pub fn chat_body(len: usize) -> Result<Vec<u8>, &'static str> {
    const PREFIX: &[u8] =
        b"{\"model\":\"fixture-model\",\"stream\":false,\"messages\":[{\"role\":\"user\",\"content\":\"";
    const SUFFIX: &[u8] = b"\"}]}";
    if len < PREFIX.len() + SUFFIX.len() {
        return Err("body shorter than the chat envelope");
    }
    let mut out = Vec::with_capacity(len);
    out.extend_from_slice(PREFIX);
    out.resize(len - SUFFIX.len(), b'a');
    out.extend_from_slice(SUFFIX);
    Ok(out)
}

/// Ceiling-rank percentile. `samples` are nanoseconds and are sorted in place.
pub fn percentile_seconds(samples: &mut [u64], quantile: f64) -> Option<f64> {
    if samples.is_empty() {
        return None;
    }
    samples.sort_unstable();
    let rank = ((samples.len() as f64) * quantile).ceil() as usize;
    let index = rank.saturating_sub(1).min(samples.len() - 1);
    Some(samples[index] as f64 / 1_000_000_000.0)
}

/// Smallest histogram `le` covering at least 99% of samples. `+Inf` is infinite.
pub fn overhead_sample(rendered: &str) -> Sample {
    let mut count = 0u64;
    let mut buckets = Vec::new();
    for line in rendered.lines() {
        if let Some(rest) = line.strip_prefix(&format!("{METRIC}_count{{")) {
            count = rest
                .split_whitespace()
                .nth(1)
                .unwrap_or("0")
                .parse()
                .unwrap_or(0);
        } else if line.starts_with(&format!("{METRIC}_bucket{{")) {
            let le = line
                .split("le=\"")
                .nth(1)
                .and_then(|text| text.split('"').next())
                .unwrap_or("");
            let value = if le == "+Inf" {
                f64::INFINITY
            } else {
                le.parse().unwrap_or(f64::INFINITY)
            };
            let cumulative = line
                .split_whitespace()
                .next_back()
                .unwrap_or("0")
                .parse()
                .unwrap_or(0);
            buckets.push((value, cumulative));
        }
    }
    if count == 0 {
        return Sample {
            count,
            p99_le: None,
        };
    }
    let need = ((count as f64) * 0.99).ceil() as u64;
    let p99_le = buckets
        .into_iter()
        .find(|(_, cumulative)| *cumulative >= need)
        .map(|(le, _)| le);
    Sample { count, p99_le }
}

pub async fn execute(plan: &Plan) -> Result<Report, String> {
    if plan.rps == 0 || plan.seconds == 0 || plan.concurrency == 0 {
        return Err("rps, seconds, and concurrency must be non-zero".to_string());
    }
    let total = plan
        .rps
        .checked_mul(plan.seconds)
        .ok_or("rps * seconds overflowed")?;
    let body = chat_body(plan.body_bytes)?;
    let payload = Arc::new(request_bytes(
        &plan.target.to_string(),
        &body,
        plan.api_key.as_deref(),
    ));
    let spacing = Duration::from_secs_f64(1.0 / plan.rps as f64);
    let wall = std::time::Instant::now();
    let start = tokio::time::Instant::now();
    let next = Arc::new(AtomicU64::new(0));
    let ok = Arc::new(AtomicU64::new(0));
    let client_errors = Arc::new(AtomicU64::new(0));
    let server_errors = Arc::new(AtomicU64::new(0));
    let transport_errors = Arc::new(AtomicU64::new(0));
    let mut tasks = Vec::with_capacity(plan.concurrency);
    for _ in 0..plan.concurrency {
        let payload = Arc::clone(&payload);
        let next = Arc::clone(&next);
        let ok = Arc::clone(&ok);
        let client_errors = Arc::clone(&client_errors);
        let server_errors = Arc::clone(&server_errors);
        let transport_errors = Arc::clone(&transport_errors);
        let target = plan.target;
        tasks.push(tokio::spawn(async move {
            worker(
                target,
                payload,
                total,
                spacing,
                start,
                next,
                ok,
                client_errors,
                server_errors,
                transport_errors,
            )
            .await
        }));
    }
    let mut ttfb_ns = Vec::new();
    for task in tasks {
        ttfb_ns.extend(task.await.map_err(|_| "load worker panicked".to_string())?);
    }
    let elapsed_s = wall.elapsed().as_secs_f64();
    let ok_count = ok.load(Ordering::Relaxed);
    let achieved_rps = if elapsed_s > 0.0 {
        ok_count as f64 / elapsed_s
    } else {
        0.0
    };
    let ttfb_p50_s = percentile_seconds(&mut ttfb_ns, 0.50);
    let ttfb_p99_s = percentile_seconds(&mut ttfb_ns, 0.99);
    let mut rendered = fetch_metrics(plan.metrics).await?;
    let mut sample = overhead_sample(&rendered);
    let seen = ok.load(Ordering::Relaxed);
    if sample.count < seen {
        tokio::time::sleep(Duration::from_millis(50)).await;
        rendered = fetch_metrics(plan.metrics).await?;
        sample = overhead_sample(&rendered);
    }
    Ok(Report {
        requests: total,
        ok: ok.load(Ordering::Relaxed),
        client_errors: client_errors.load(Ordering::Relaxed),
        server_errors: server_errors.load(Ordering::Relaxed),
        transport_errors: transport_errors.load(Ordering::Relaxed),
        histogram_count: sample.count,
        p99_le: sample.p99_le,
        elapsed_s,
        achieved_rps,
        ttfb_p50_s,
        ttfb_p99_s,
    })
}

pub async fn execute_streams(plan: &Plan) -> Result<StreamReport, String> {
    if plan.concurrency == 0 || plan.seconds == 0 {
        return Err("concurrency and seconds must be non-zero".to_string());
    }
    let payload = Arc::new(stream_request(
        &plan.target.to_string(),
        plan.api_key.as_deref(),
    ));
    let ok = Arc::new(AtomicU64::new(0));
    let errors = Arc::new(AtomicU64::new(0));
    let mut tasks = Vec::with_capacity(plan.concurrency);
    for _ in 0..plan.concurrency {
        let payload = Arc::clone(&payload);
        let ok = Arc::clone(&ok);
        let errors = Arc::clone(&errors);
        let target = plan.target;
        let limit = Duration::from_secs(plan.seconds);
        tasks.push(tokio::spawn(async move {
            match timeout(limit, one_stream(target, payload)).await {
                Ok(Ok(code)) if (200..300).contains(&code) => {
                    ok.fetch_add(1, Ordering::Relaxed);
                }
                _ => {
                    errors.fetch_add(1, Ordering::Relaxed);
                }
            }
        }));
    }
    for task in tasks {
        task.await
            .map_err(|_| "stream worker panicked".to_string())?;
    }
    Ok(StreamReport {
        opened: plan.concurrency as u64,
        ok: ok.load(Ordering::Relaxed),
        errors: errors.load(Ordering::Relaxed),
    })
}

#[allow(clippy::too_many_arguments)]
async fn worker(
    target: SocketAddr,
    payload: Arc<Vec<u8>>,
    total: u64,
    spacing: Duration,
    start: tokio::time::Instant,
    next: Arc<AtomicU64>,
    ok: Arc<AtomicU64>,
    client_errors: Arc<AtomicU64>,
    server_errors: Arc<AtomicU64>,
    transport_errors: Arc<AtomicU64>,
) -> Vec<u64> {
    let mut stream = None;
    let mut samples = Vec::new();
    loop {
        let index = next.fetch_add(1, Ordering::Relaxed);
        if index >= total {
            break;
        }
        let due = start + spacing * (index as u32);
        tokio::time::sleep_until(due).await;
        if stream.is_none() {
            match connect(target).await {
                Ok(opened) => stream = Some(opened),
                Err(_) => {
                    transport_errors.fetch_add(1, Ordering::Relaxed);
                    continue;
                }
            }
        }
        let Some(sock) = stream.as_mut() else {
            continue;
        };
        match timeout(REQUEST_TIMEOUT, round(sock, &payload)).await {
            Ok(Ok((code, ttfb))) if (200..300).contains(&code) => {
                ok.fetch_add(1, Ordering::Relaxed);
                samples.push(ttfb.as_nanos() as u64);
            }
            Ok(Ok((code, _))) if code >= 500 => {
                server_errors.fetch_add(1, Ordering::Relaxed);
                stream = None;
            }
            Ok(Ok(_)) => {
                client_errors.fetch_add(1, Ordering::Relaxed);
                stream = None;
            }
            _ => {
                transport_errors.fetch_add(1, Ordering::Relaxed);
                stream = None;
            }
        }
    }
    samples
}

async fn connect(addr: SocketAddr) -> io::Result<TcpStream> {
    let stream = timeout(Duration::from_secs(2), TcpStream::connect(addr))
        .await
        .map_err(|_| io::Error::new(ErrorKind::TimedOut, "connect"))??;
    stream.set_nodelay(true)?;
    Ok(stream)
}

fn request_bytes(host: &str, body: &[u8], api_key: Option<&str>) -> Vec<u8> {
    let mut head = format!(
        "POST /v1/chat/completions HTTP/1.1\r\nHost: {host}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
        body.len()
    );
    if let Some(key) = api_key {
        head.push_str("Authorization: Bearer ");
        head.push_str(key);
        head.push_str("\r\n");
    }
    head.push_str("Connection: keep-alive\r\n\r\n");
    let mut out = Vec::with_capacity(head.len() + body.len());
    out.extend_from_slice(head.as_bytes());
    out.extend_from_slice(body);
    out
}

async fn round(stream: &mut TcpStream, payload: &[u8]) -> io::Result<(u16, Duration)> {
    stream.write_all(payload).await?;
    stream.flush().await?;
    let (code, _, ttfb) = read_message(stream).await?;
    Ok((code, ttfb))
}

fn stream_request(host: &str, api_key: Option<&str>) -> Vec<u8> {
    let body =
        br#"{"model":"fixture-model","stream":true,"messages":[{"role":"user","content":"hi"}]}"#;
    let mut head = format!(
        "POST /v1/chat/completions HTTP/1.1\r\nHost: {host}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
        body.len()
    );
    if let Some(key) = api_key {
        head.push_str("Authorization: Bearer ");
        head.push_str(key);
        head.push_str("\r\n");
    }
    head.push_str("Connection: close\r\n\r\n");
    let mut out = Vec::with_capacity(head.len() + body.len());
    out.extend_from_slice(head.as_bytes());
    out.extend_from_slice(body);
    out
}

async fn one_stream(target: SocketAddr, payload: Arc<Vec<u8>>) -> io::Result<u16> {
    let mut stream = connect(target).await?;
    let (code, _) = round(&mut stream, &payload).await?;
    Ok(code)
}

async fn fetch_metrics(addr: SocketAddr) -> Result<String, String> {
    let mut stream = connect(addr)
        .await
        .map_err(|err| format!("metrics connect: {err}"))?;
    let request = format!("GET /metrics HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(|err| format!("metrics write: {err}"))?;
    let (code, body, _) = read_message(&mut stream)
        .await
        .map_err(|err| format!("metrics read: {err}"))?;
    if code != 200 {
        return Err(format!("metrics status {code}"));
    }
    String::from_utf8(body).map_err(|_| "metrics body is not utf-8".to_string())
}

async fn read_message(stream: &mut TcpStream) -> io::Result<(u16, Vec<u8>, Duration)> {
    let started = std::time::Instant::now();
    let mut ttfb = None;
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        let n = stream.read(&mut tmp).await?;
        if n == 0 {
            return Err(io::Error::new(ErrorKind::UnexpectedEof, "headers"));
        }
        if ttfb.is_none() {
            ttfb = Some(started.elapsed());
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|window| window == b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() > 64 * 1024 {
            return Err(io::Error::new(ErrorKind::InvalidData, "headers"));
        }
    };
    let head = std::str::from_utf8(&buf[..header_end])
        .map_err(|_| io::Error::new(ErrorKind::InvalidData, "utf8"))?;
    let code = status_code(head)?;
    let mut pending = buf[header_end..].to_vec();
    let body = if transfer_chunked(head) {
        read_chunked(stream, &mut pending).await?
    } else {
        let length = content_length(head).unwrap_or(0);
        while pending.len() < length {
            let n = stream.read(&mut tmp).await?;
            if n == 0 {
                return Err(io::Error::new(ErrorKind::UnexpectedEof, "body"));
            }
            pending.extend_from_slice(&tmp[..n]);
        }
        if pending.len() > length {
            return Err(io::Error::new(ErrorKind::InvalidData, "extra body bytes"));
        }
        pending
    };
    Ok((code, body, ttfb.unwrap_or_else(|| started.elapsed())))
}

fn status_code(head: &str) -> io::Result<u16> {
    head.split_whitespace()
        .nth(1)
        .and_then(|token| token.parse().ok())
        .ok_or_else(|| io::Error::new(ErrorKind::InvalidData, "status"))
}

fn content_length(head: &str) -> Option<usize> {
    for line in head.lines() {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        if name.trim().eq_ignore_ascii_case("content-length") {
            return value.trim().parse().ok();
        }
    }
    None
}

fn transfer_chunked(head: &str) -> bool {
    head.lines().any(|line| {
        let Some((name, value)) = line.split_once(':') else {
            return false;
        };
        name.trim().eq_ignore_ascii_case("transfer-encoding")
            && value.to_ascii_lowercase().contains("chunked")
    })
}

async fn read_chunked(stream: &mut TcpStream, pending: &mut Vec<u8>) -> io::Result<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let line = read_line(stream, pending).await?;
        let size = usize::from_str_radix(line.split(';').next().unwrap_or("").trim(), 16)
            .map_err(|_| io::Error::new(ErrorKind::InvalidData, "chunk size"))?;
        if size == 0 {
            let _ = read_line(stream, pending).await?;
            break;
        }
        while pending.len() < size + 2 {
            let mut tmp = [0u8; 1024];
            let n = stream.read(&mut tmp).await?;
            if n == 0 {
                return Err(io::Error::new(ErrorKind::UnexpectedEof, "chunk"));
            }
            pending.extend_from_slice(&tmp[..n]);
        }
        out.extend_from_slice(&pending[..size]);
        if &pending[size..size + 2] != b"\r\n" {
            return Err(io::Error::new(ErrorKind::InvalidData, "chunk"));
        }
        pending.drain(..size + 2);
    }
    Ok(out)
}

async fn read_line(stream: &mut TcpStream, pending: &mut Vec<u8>) -> io::Result<String> {
    loop {
        if let Some(pos) = pending.windows(2).position(|window| window == b"\r\n") {
            let line = String::from_utf8_lossy(&pending[..pos]).into_owned();
            pending.drain(..pos + 2);
            return Ok(line);
        }
        let mut tmp = [0u8; 512];
        let n = stream.read(&mut tmp).await?;
        if n == 0 {
            return Err(io::Error::new(ErrorKind::UnexpectedEof, "line"));
        }
        pending.extend_from_slice(&tmp[..n]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[test]
    fn chat_body_is_exact_and_rejects_a_short_envelope() {
        assert!(chat_body(8).is_err());
        let body = chat_body(1024).unwrap();
        assert_eq!(body.len(), 1024);
        let text = std::str::from_utf8(&body).unwrap();
        assert!(text.starts_with("{\"model\":\"fixture-model\""));
        assert!(text.contains("\"messages\""));
        assert!(text.ends_with("\"}]}"));
    }

    #[test]
    fn p99_uses_the_bucket_under_the_ci_limit() {
        let rendered = "\
ih_overhead_header_to_upstream_seconds_bucket{route=\"/v1/chat/completions\",le=\"0.01\"} 98
ih_overhead_header_to_upstream_seconds_bucket{route=\"/v1/chat/completions\",le=\"0.014\"} 99
ih_overhead_header_to_upstream_seconds_bucket{route=\"/v1/chat/completions\",le=\"0.05\"} 100
ih_overhead_header_to_upstream_seconds_bucket{route=\"/v1/chat/completions\",le=\"+Inf\"} 100
ih_overhead_header_to_upstream_seconds_count{route=\"/v1/chat/completions\"} 100
";
        let sample = overhead_sample(rendered);
        assert_eq!(sample.count, 100);
        assert_eq!(sample.p99_le, Some(0.014));
        assert!(sample.p99_le.unwrap() < CI_OVERHEAD_P99_SECONDS);
    }

    #[test]
    fn p99_above_the_last_passing_bucket_fails_the_gate() {
        let rendered = "\
ih_overhead_header_to_upstream_seconds_bucket{route=\"/v1/chat/completions\",le=\"0.014\"} 98
ih_overhead_header_to_upstream_seconds_bucket{route=\"/v1/chat/completions\",le=\"0.05\"} 100
ih_overhead_header_to_upstream_seconds_bucket{route=\"/v1/chat/completions\",le=\"+Inf\"} 100
ih_overhead_header_to_upstream_seconds_count{route=\"/v1/chat/completions\"} 100
";
        let sample = overhead_sample(rendered);
        assert_eq!(sample.p99_le, Some(0.05));
        let report = Report {
            requests: 100,
            ok: 100,
            client_errors: 0,
            server_errors: 0,
            transport_errors: 0,
            histogram_count: sample.count,
            p99_le: sample.p99_le,
            elapsed_s: 1.0,
            achieved_rps: 100.0,
            ttfb_p50_s: None,
            ttfb_p99_s: None,
        };
        assert!(!report.passed());
    }

    #[test]
    fn infinite_bucket_does_not_pass() {
        let rendered = "\
ih_overhead_header_to_upstream_seconds_bucket{route=\"/v1/chat/completions\",le=\"+Inf\"} 1
ih_overhead_header_to_upstream_seconds_count{route=\"/v1/chat/completions\"} 1
";
        let sample = overhead_sample(rendered);
        assert!(sample.p99_le.unwrap().is_infinite());
    }

    #[tokio::test]
    async fn one_connection_reads_two_keep_alive_responses() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = Vec::new();
            let mut tmp = [0u8; 2048];
            for _ in 0..2 {
                let header_end = loop {
                    let n = sock.read(&mut tmp).await.unwrap();
                    buf.extend_from_slice(&tmp[..n]);
                    if let Some(pos) = buf.windows(4).position(|window| window == b"\r\n\r\n") {
                        break pos + 4;
                    }
                };
                let head = String::from_utf8_lossy(&buf[..header_end]).into_owned();
                let length = content_length(&head).unwrap();
                while buf.len() < header_end + length {
                    let n = sock.read(&mut tmp).await.unwrap();
                    buf.extend_from_slice(&tmp[..n]);
                }
                buf.clear();
                let response =
                    b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok";
                sock.write_all(response).await.unwrap();
            }
        });
        let mut stream = connect(addr).await.unwrap();
        let payload = request_bytes(&addr.to_string(), &chat_body(1024).unwrap(), None);
        let (first, _) = round(&mut stream, &payload).await.unwrap();
        let (second, _) = round(&mut stream, &payload).await.unwrap();
        assert_eq!(first, 200);
        assert_eq!(second, 200);
    }

    #[test]
    fn percentile_uses_the_ceiling_rank() {
        let mut samples: Vec<u64> = (1..=100).map(|n| n * 1_000_000).collect();
        let p50 = percentile_seconds(&mut samples, 0.50).unwrap();
        let p99 = percentile_seconds(&mut samples, 0.99).unwrap();
        assert!((p50 - 0.05).abs() < 1e-9);
        assert!((p99 - 0.099).abs() < 1e-9);
    }
}
