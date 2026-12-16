//! Exact method and path match. Unknown paths use the OpenAI error shape.
//! `/v1/messages` uses the Anthropic shape.

use crate::body::RespBody;
use crate::config::{snapshot_is_known, State};
use crate::routes::{chat, models};
use bytes::Bytes;
use hyper::body::Incoming;
use hyper::{Method, Request, Response, StatusCode};
use ih_core::{
    classify, gateway_not_ready, not_found, route_error, Dispatch, ErrorBody, RouteError,
};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Clone, Copy)]
pub enum Port {
    Public,
    Admin,
}

pub async fn dispatch(
    request: Request<Incoming>,
    state: Arc<State>,
    port: Port,
) -> Response<RespBody> {
    let method = request.method().clone();
    let path = request.uri().path().to_string();
    match (port, method, path.as_str()) {
        (_, Method::GET, "/healthz") => json(StatusCode::OK, br#"{"status":"ok"}"#),
        (Port::Admin, Method::GET, "/readyz") => ready(&state),
        (Port::Admin, Method::POST, "/admin/drain") => {
            if state.usage.drain() {
                json(StatusCode::OK, br#"{"status":"drained"}"#)
            } else {
                json(StatusCode::INTERNAL_SERVER_ERROR, br#"{"status":"spill"}"#)
            }
        }
        (Port::Admin, Method::GET, "/metrics") => {
            if let Some(published) = state.published() {
                let now = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or(Duration::ZERO)
                    .as_secs() as i64;
                let age = now.saturating_sub(published.snapshot.compiled_at.timestamp());
                state
                    .metrics
                    .set_snapshot(published.snapshot.revision, Duration::from_secs(age as u64));
                let idle = published
                    .lanes
                    .values()
                    .map(|lane| lane.pool.idle_count())
                    .sum();
                state.metrics.set_pool_idle(idle);
                let mut open = Vec::new();
                for lane in published.lanes.values() {
                    let value = {
                        let breaker = lane.breaker.lock().unwrap_or_else(|err| err.into_inner());
                        u64::from(
                            breaker.state(std::time::Instant::now()) == ih_core::BreakerState::Open,
                        )
                    };
                    open.push((lane.id.to_string(), value));
                }
                open.sort();
                state.metrics.set_circuit_open(open);
            }
            Response::builder()
                .status(StatusCode::OK)
                .header("content-type", "text/plain; version=0.0.4")
                .body(RespBody::full(Bytes::from(state.metrics.render())))
                .expect("metrics")
        }
        (Port::Public, _, _) => public(request, state).await,
        _ => error_response(&not_found(), &chat::request_id(request.headers())),
    }
}

async fn public(request: Request<Incoming>, state: Arc<State>) -> Response<RespBody> {
    let method = request.method().as_str();
    let path = request.uri().path();
    let anthropic_version = request
        .headers()
        .get("anthropic-version")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| !value.is_empty());
    let request_id = chat::request_id(request.headers());
    match classify(method, path, anthropic_version) {
        Dispatch::Forward { family, capability } => {
            chat::forward(request, state, family, capability).await
        }
        Dispatch::NotImplemented { family } => error_response(
            &route_error(family, RouteError::NotImplemented),
            &request_id,
        ),
        Dispatch::NotFound { family } => {
            error_response(&route_error(family, RouteError::NotFound), &request_id)
        }
        Dispatch::Models { anthropic_shape } => {
            models::serve(request, state, anthropic_shape).await
        }
        Dispatch::Unknown => error_response(&not_found(), &request_id),
    }
}

fn ready(state: &State) -> Response<RespBody> {
    match state.published() {
        Some(published) if snapshot_is_known(&published.snapshot) => {
            json(StatusCode::OK, br#"{"status":"ok"}"#)
        }
        _ => error_response(&gateway_not_ready(), "ready"),
    }
}

fn json(status: StatusCode, body: &'static [u8]) -> Response<RespBody> {
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .body(RespBody::full(Bytes::from_static(body)))
        .expect("json")
}

pub fn error_response(err: &ErrorBody, request_id: &str) -> Response<RespBody> {
    let mut builder = Response::builder()
        .status(err.status)
        .header("content-type", "application/json")
        .header("x-request-id", request_id);
    if let Some(seconds) = err.retry_after {
        builder = builder.header("retry-after", seconds.to_string());
    }
    builder
        .body(RespBody::full(Bytes::copy_from_slice(&err.json)))
        .expect("error")
}
