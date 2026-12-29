//! Accept loop for the public port and the loopback admin port.

use crate::config::State;
use crate::router::{dispatch, Port};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use ih_core::{HEADER_READ_TIMEOUT, MAX_HEADER_BYTES};
use std::convert::Infallible;
use std::io;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::signal::unix::{signal, SignalKind};
use tokio::task::JoinHandle;

/// The address the request arrived from. hyper 1 has no `Connected`, so the
/// accept loop puts it on the request.
#[derive(Clone, Copy, Debug)]
pub struct PeerAddr(pub std::net::SocketAddr);

pub async fn serve(public: TcpListener, admin: TcpListener, state: Arc<State>) -> io::Result<()> {
    crate::snapshot::spawn(Arc::clone(&state));
    crate::snapshot::spawn_leases(Arc::clone(&state));
    let inflight = Arc::new(AtomicUsize::new(0));
    let tasks = Arc::new(Mutex::new(Vec::<JoinHandle<()>>::new()));
    let mut sigterm = signal(SignalKind::terminate())?;
    let mut sigint = signal(SignalKind::interrupt())?;
    loop {
        tokio::select! {
            _ = sigterm.recv() => break,
            _ = sigint.recv() => break,
            accepted = public.accept() => {
                let (stream, peer) = accepted?;
                spawn_drive(stream, peer, Arc::clone(&state), Port::Public, Arc::clone(&inflight), Arc::clone(&tasks));
            }
            accepted = admin.accept() => {
                let (stream, peer) = accepted?;
                spawn_drive(stream, peer, Arc::clone(&state), Port::Admin, Arc::clone(&inflight), Arc::clone(&tasks));
            }
        }
    }
    let deadline = Instant::now() + Duration::from_secs(15);
    while inflight.load(Ordering::Relaxed) > 0 && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let pending = std::mem::take(&mut *tasks.lock().unwrap_or_else(|err| err.into_inner()));
    for handle in &pending {
        handle.abort();
    }
    for handle in pending {
        let _ = handle.await;
    }
    let stop = Instant::now() + Duration::from_secs(2);
    while inflight.load(Ordering::Relaxed) > 0 && Instant::now() < stop {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    state.usage.drain();
    Ok(())
}

fn spawn_drive(
    stream: tokio::net::TcpStream,
    peer: std::net::SocketAddr,
    state: Arc<State>,
    port: Port,
    inflight: Arc<AtomicUsize>,
    tasks: Arc<Mutex<Vec<JoinHandle<()>>>>,
) {
    inflight.fetch_add(1, Ordering::AcqRel);
    let handle = tokio::spawn(async move {
        let _guard = InflightConn(inflight);
        let _ = drive(stream, peer, state, port).await;
    });
    let mut guard = tasks.lock().unwrap_or_else(|err| err.into_inner());
    guard.retain(|task| !task.is_finished());
    guard.push(handle);
}

struct InflightConn(Arc<AtomicUsize>);

impl Drop for InflightConn {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

async fn drive(
    stream: tokio::net::TcpStream,
    peer: std::net::SocketAddr,
    state: Arc<State>,
    port: Port,
) -> Result<(), hyper::Error> {
    let io = TokioIo::new(stream);
    let service = service_fn(move |mut request: hyper::Request<Incoming>| {
        request.extensions_mut().insert(PeerAddr(peer));
        let state = Arc::clone(&state);
        async move { Ok::<_, Infallible>(dispatch(request, state, port).await) }
    });
    http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(HEADER_READ_TIMEOUT)
        .max_buf_size(MAX_HEADER_BYTES)
        .serve_connection(io, service)
        .await
}
