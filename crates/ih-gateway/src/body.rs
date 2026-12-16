//! Response body. The client socket pulls frames, which is what stops the
//! upstream read. Dropping the body aborts the upstream connection.

use crate::metrics::Metrics;
use crate::pool::{BodyMode, Conn, Pool};
use crate::usage::UsageHub;
use bytes::Bytes;
use http_body::Frame;
use http_body_util::Full;
use hyper::body::Body;
use ih_core::{RequestMeta, Usage, UsageParser, UsageRecord, UsageSource};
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

/// Ids a log line carries when they exist. Never a header, never a body.
#[derive(Clone, Default)]
pub struct LogIds {
    pub org_id: Option<String>,
    pub project_id: Option<String>,
    pub key_id: Option<String>,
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
    pub ids: LogIds,
    pub meta: Option<RequestMeta>,
    pub usage: Option<Arc<UsageHub>>,
    pub meter: Option<StreamMeter>,
}

/// What a streamed response is metered with. The parser is fed every chunk
/// the client receives; the estimate is the pre-charge reservation used when
/// the provider never reported usage.
pub struct StreamMeter {
    pub capability: String,
    pub estimated: Usage,
    pub parser: Box<dyn UsageParser>,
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
        let mut done = done;
        let mut meter = done.meter.take();
        if !prefix.is_empty() {
            if let Some(meter) = meter.as_mut() {
                meter.parser.observe(&prefix);
            }
            if tx.send(prefix).await.is_err() {
                return;
            }
        }
        let limit = PumpLimit {
            idle,
            deadline,
            stream_error: done.stream_error,
        };
        pump(conn, pool, mode, reusable, limit, tx, meter.as_mut()).await;
        done.metrics
            .observe_duration(done.route, done.status, done.started.elapsed());
        access_log(
            &done.request_id,
            &done.ids,
            done.deployment_id.as_deref(),
            done.status,
            done.started.elapsed(),
        );
        if let (Some(usage), Some(mut meta)) = (&done.usage, done.meta.clone()) {
            meta.latency_ms = Some(done.started.elapsed().as_millis() as i32);
            match meter {
                Some(meter) => {
                    let parsed = meter.parser.usage();
                    let settled = if parsed.source == UsageSource::Provider {
                        parsed
                    } else {
                        meter.estimated
                    };
                    if settled.source == UsageSource::Estimated {
                        done.metrics.add_usage_estimated();
                    }
                    usage.try_record(
                        UsageRecord {
                            request_id: meta.request_id,
                            created_at_unix: meta.created_at_unix,
                            org_id: meta.org_id,
                            team_id: meta.team_id,
                            project_id: meta.project_id,
                            key_id_b64: meta.key_id_b64.clone(),
                            public_model: meta.public_model.clone().unwrap_or_default(),
                            capability: meter.capability,
                            status: if done.status < 400 { "ok" } else { "error" }.into(),
                            http_status: done.status,
                            usage: settled,
                            cost_micro_usd: None,
                            latency_ms: done.started.elapsed().as_millis() as u64,
                            stream: true,
                        },
                        Some(meta),
                    );
                }
                None => usage.try_meta(meta),
            }
        }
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
    mut meter: Option<&mut StreamMeter>,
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
                        if let Some(meter) = meter.as_mut() {
                            meter.parser.observe(&bytes);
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

pub fn access_log(
    request_id: &str,
    ids: &LogIds,
    deployment_id: Option<&str>,
    status: u16,
    latency: Duration,
) {
    let mut line = format!(
        "{{\"request_id\":\"{}\",\"status\":{status},\"latency_ms\":{}",
        escape(request_id),
        latency.as_millis()
    );
    for (name, value) in [
        ("org_id", &ids.org_id),
        ("project_id", &ids.project_id),
        ("key_id", &ids.key_id),
        ("deployment_id", &deployment_id.map(str::to_string)),
    ] {
        if let Some(value) = value {
            line.push_str(&format!(",\"{name}\":\"{}\"", escape(value)));
        }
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
