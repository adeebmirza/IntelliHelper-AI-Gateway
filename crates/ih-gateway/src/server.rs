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

pub async fn serve(public: TcpListener, admin: TcpListener, state: Arc<State>) -> io::Result<()> {
    crate::snapshot::spawn(Arc::clone(&state));
    crate::snapshot::spawn_leases(Arc::clone(&state));
    loop {
        tokio::select! {
            accepted = public.accept() => {
                let (stream, _) = accepted?;
                let state = Arc::clone(&state);
                tokio::spawn(async move {
                    let _ = drive(stream, state, Port::Public).await;
                });
            }
            accepted = admin.accept() => {
                let (stream, _) = accepted?;
                let state = Arc::clone(&state);
                tokio::spawn(async move {
                    let _ = drive(stream, state, Port::Admin).await;
                });
            }
        }
    }
}

async fn drive(
    stream: tokio::net::TcpStream,
    state: Arc<State>,
    port: Port,
) -> Result<(), hyper::Error> {
    let io = TokioIo::new(stream);
    let service = service_fn(move |request: hyper::Request<Incoming>| {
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
