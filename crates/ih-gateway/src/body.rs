//! Response body. The client socket pulls frames, which is what stops the
//! upstream read. Dropping the body aborts the upstream connection.

use crate::metrics::Metrics;
use crate::pool::{BodyMode, Conn, Pool};
use bytes::Bytes;
use http_body::Frame;
use http_body_util::Full;
use hyper::body::Body;
use std::pin::Pin;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio::time::timeout;

pub struct Inflight {
    count: Arc<AtomicUsize>,
    metrics: Arc<Metrics>,
    hold: Option<ih_core::LimitHold>,
}

impl Inflight {
    pub fn try_acquire(
        count: &Arc<AtomicUsize>,
        metrics: &Arc<Metrics>,
        limit: usize,
    ) -> Option<Self> {
        loop {
            let current = count.load(Ordering::Relaxed);
            if current >= limit {
                return None;
            }
            if count
                .compare_exchange(current, current + 1, Ordering::AcqRel, Ordering::Relaxed)
                .is_ok()
            {
                metrics.set_inflight(current + 1);
                return Some(Self {
                    count: Arc::clone(count),
                    metrics: Arc::clone(metrics),
                    hold: None,
                });
            }
        }
    }
}

impl Inflight {
    pub fn set_hold(&mut self, hold: Option<ih_core::LimitHold>) {
        self.hold = hold;
    }
}

impl Drop for Inflight {
    fn drop(&mut self) {
        self.hold.take();
        let previous = self.count.fetch_sub(1, Ordering::AcqRel);
        self.metrics.set_inflight(previous.saturating_sub(1));
    }
}

/// Held until the upstream body finishes, including a streamed response.
pub struct DeploymentPermit {
    count: Arc<AtomicU32>,
}

impl DeploymentPermit {
    pub fn try_acquire(count: &Arc<AtomicU32>, limit: u32) -> Option<Self> {
        loop {
            let current = count.load(Ordering::Relaxed);
            if current >= limit {
                return None;
            }
            if count
                .compare_exchange(current, current + 1, Ordering::AcqRel, Ordering::Relaxed)
                .is_ok()
            {
                return Some(Self {
                    count: Arc::clone(count),
                });
            }
        }
    }
}

impl Drop for DeploymentPermit {
    fn drop(&mut self) {
        self.count.fetch_sub(1, Ordering::AcqRel);
    }
}

pub struct Done {
    pub status: u16,
    pub started: Instant,
    pub request_id: String,
    pub deployment_id: Option<String>,
    pub route: &'static str,
    pub stream_error: &'static [u8],
    pub metrics: Arc<Metrics>,
    pub inflight: Option<Inflight>,
    pub deployment: Option<DeploymentPermit>,
}

enum Inner {
    Full(Full<Bytes>),
    Chan(ChanBody),
}

pub struct RespBody {
    inner: Inner,
}

impl RespBody {
    pub fn full(bytes: Bytes) -> Self {
        Self {
            inner: Inner::Full(Full::new(bytes)),
        }
    }
}

struct ChanBody {
    rx: mpsc::Receiver<Bytes>,
    task: Option<JoinHandle<()>>,
    exact_length: Option<u64>,
}

impl Drop for ChanBody {
    fn drop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub fn spawn_stream(
    conn: Conn,
    pool: Arc<Pool>,
    mode: BodyMode,
    reusable: bool,
    idle: Duration,
    deadline: Instant,
    prefix: Bytes,
    done: Done,
) -> RespBody {
    let exact_length = match &mode {
        BodyMode::Length(length) => Some(*length + prefix.len() as u64),
        BodyMode::Chunked | BodyMode::Close => None,
    };
    let (tx, rx) = mpsc::channel(4);
    let task = tokio::spawn(async move {
        if !prefix.is_empty() && tx.send(prefix).await.is_err() {
            return;
        }
        let limit = PumpLimit {
            idle,
            deadline,
            stream_error: done.stream_error,
        };
        pump(conn, pool, mode, reusable, limit, tx).await;
        done.metrics
            .observe_duration(done.route, done.status, done.started.elapsed());
        access_log(
            &done.request_id,
            done.deployment_id.as_deref(),
            done.status,
            done.started.elapsed(),
        );
        drop(done.deployment);
        drop(done.inflight);
    });
    RespBody {
        inner: Inner::Chan(ChanBody {
            rx,
            task: Some(task),
            exact_length,
        }),
    }
}

struct PumpLimit {
    idle: Duration,
    deadline: Instant,
    stream_error: &'static [u8],
}

async fn pump(
    mut conn: Conn,
    pool: Arc<Pool>,
    mut mode: BodyMode,
    reusable: bool,
    limit: PumpLimit,
    tx: mpsc::Sender<Bytes>,
) {
    loop {
        if Instant::now() >= limit.deadline {
            let _ = tx.send(Bytes::from_static(limit.stream_error)).await;
            return;
        }
        let read = conn.next_data(&mut mode);
        tokio::select! {
            _ = tx.closed() => return,
            result = timeout(limit.idle, read) => {
                match result {
                    Ok(Ok(Some(bytes))) => {
                        if bytes.is_empty() {
                            continue;
                        }
                        if tx.send(bytes).await.is_err() {
                            return;
                        }
                    }
                    Ok(Ok(None)) => {
                        if reusable && !matches!(mode, BodyMode::Close) && conn.buf_empty() {
                            pool.release(conn);
                        }
                        return;
                    }
                    Ok(Err(_)) | Err(_) => {
                        let _ = tx.send(Bytes::from_static(limit.stream_error)).await;
                        return;
                    }
                }
            }
        }
    }
}

pub fn access_log(request_id: &str, deployment_id: Option<&str>, status: u16, latency: Duration) {
    let mut line = format!(
        "{{\"request_id\":\"{}\",\"status\":{status},\"latency_ms\":{}",
        escape(request_id),
        latency.as_millis()
    );
    if let Some(id) = deployment_id {
        line.push_str(",\"deployment_id\":\"");
        line.push_str(&escape(id));
        line.push('"');
    }
    line.push('}');
    println!("{line}");
}

fn escape(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"")
}

impl Body for RespBody {
    type Data = Bytes;
    type Error = std::io::Error;

    fn size_hint(&self) -> http_body::SizeHint {
        match &self.inner {
            Inner::Full(body) => body.size_hint(),
            Inner::Chan(body) => match body.exact_length {
                Some(length) => http_body::SizeHint::with_exact(length),
                None => http_body::SizeHint::default(),
            },
        }
    }

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        match &mut self.get_mut().inner {
            Inner::Full(body) => Pin::new(body)
                .poll_frame(cx)
                .map(|item| item.map(|result| result.map_err(|err| match err {}))),
            Inner::Chan(body) => match Pin::new(&mut body.rx).poll_recv(cx) {
                Poll::Pending => Poll::Pending,
                Poll::Ready(Some(bytes)) => Poll::Ready(Some(Ok(Frame::data(bytes)))),
                Poll::Ready(None) => Poll::Ready(None),
            },
        }
    }
}
