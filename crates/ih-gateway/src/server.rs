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
use std::sync::Arc;
use tokio::net::TcpListener;

/// The address the request arrived from. hyper 1 has no `Connected`, so the
/// accept loop puts it on the request.
#[derive(Clone, Copy, Debug)]
pub struct PeerAddr(pub std::net::SocketAddr);

pub async fn serve(public: TcpListener, admin: TcpListener, state: Arc<State>) -> io::Result<()> {
    crate::snapshot::spawn(Arc::clone(&state));
    crate::snapshot::spawn_leases(Arc::clone(&state));
    loop {
        tokio::select! {
            accepted = public.accept() => {
                let (stream, peer) = accepted?;
                let state = Arc::clone(&state);
                tokio::spawn(async move {
                    let _ = drive(stream, peer, state, Port::Public).await;
                });
            }
            accepted = admin.accept() => {
                let (stream, peer) = accepted?;
                let state = Arc::clone(&state);
                tokio::spawn(async move {
                    let _ = drive(stream, peer, state, Port::Admin).await;
                });
            }
        }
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
