//! Forward chat, messages, count_tokens, and embeddings.
//! The scanned body is forwarded unchanged.

use crate::body::{access_log, spawn_stream, Done, Inflight, RespBody};
use crate::config::{presented_secret, snapshot_is_known, State};
use crate::pool::{request_head, UpstreamError};
use crate::router::error_response;
use bytes::Bytes;
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::{HeaderMap, Request, Response};
use ih_core::{
    anthropic_upstream_sse_error, model_access, openai_upstream_sse_error, route_error, scan,
    AuthenticatedKey, ErrorBody, HeaderValue, ModelAccess, ProtocolFamily, ProviderAdapter,
    ProviderError, RouteError, ScanError, CHAT_BODY_MAX, EMBEDDINGS_BODY_MAX, MAX_INFLIGHT,
};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const ALLOW: &[&str] = &[
    "content-type",
    "accept",
    "anthropic-version",
    "anthropic-beta",
];

pub async fn forward(
    request: Request<Incoming>,
    state: Arc<State>,
    family: ProtocolFamily,
    capability: ih_core::Capability,
) -> Response<RespBody> {
    let started = Instant::now();
    let route = route_label(family, capability);
    let (parts, body) = request.into_parts();
    let request_id = request_id(&parts.headers);
    let deployment = state
        .upstream
        .as_ref()
        .map(|upstream| upstream.deployment_id.clone());
    let authed = match admit(&state, &parts.headers, family) {
        Ok(key) => key,
        Err(err) => {
            return fail(
                &state,
                &request_id,
                deployment.as_deref(),
                route,
                started,
                err,
                None,
            );
        }
    };
    let body_limit = body_max(capability);

    let Some(snapshot) = &state.snapshot else {
        return fail(
            &state,
            &request_id,
            None,
            route,
            started,
            route_error(family, RouteError::GatewayNotReady),
            None,
        );
    };
    if !snapshot_is_known(snapshot) {
        return fail(
            &state,
            &request_id,
            deployment.as_deref(),
            route,
            started,
            route_error(family, RouteError::GatewayNotReady),
            None,
        );
    }
    let (Some(upstream), Some(pool)) = (&state.upstream, &state.pool) else {
        return fail(
            &state,
            &request_id,
            deployment.as_deref(),
            route,
            started,
            route_error(family, RouteError::GatewayNotReady),
            None,
        );
    };

    if encoding_rejected(&parts.headers) {
        return fail(
            &state,
            &request_id,
            deployment.as_deref(),
            route,
            started,
            route_error(family, RouteError::UnsupportedEncoding),
            None,
        );
    }
    if content_length_too_big(&parts.headers, body_limit) {
        return fail(
            &state,
            &request_id,
            deployment.as_deref(),
            route,
            started,
            route_error(family, RouteError::RequestTooLarge),
            None,
        );
    }

    let Some(inflight) = Inflight::try_acquire(&state.inflight, &state.metrics, MAX_INFLIGHT)
    else {
        return fail(
            &state,
            &request_id,
            deployment.as_deref(),
            route,
            started,
            route_error(family, RouteError::Overloaded),
            None,
        );
    };

    let bytes = match read_body(body, body_limit).await {
        Ok(bytes) => bytes,
        Err(ReadFail::TooLarge) => {
            return fail(
                &state,
                &request_id,
                deployment.as_deref(),
                route,
                started,
                route_error(family, RouteError::RequestTooLarge),
                Some(inflight),
            )
        }
        Err(ReadFail::Io) => {
            return fail(
                &state,
                &request_id,
                deployment.as_deref(),
                route,
                started,
                route_error(family, RouteError::InvalidJson),
                Some(inflight),
            )
        }
    };
    let scanned = match scan(&bytes) {
        Ok(scanned) => scanned,
        Err(err) => {
            let kind = match err {
                ScanError::WrongType(field) => RouteError::WrongType(field),
                ScanError::Invalid => RouteError::InvalidJson,
            };
            return fail(
                &state,
                &request_id,
                deployment.as_deref(),
                route,
                started,
                route_error(family, kind),
                Some(inflight),
            );
        }
    };
    if let Some(key) = &authed {
        let Some(snapshot) = state.snapshot.as_ref() else {
            return fail(
                &state,
                &request_id,
                deployment.as_deref(),
                route,
                started,
                route_error(family, RouteError::GatewayNotReady),
                Some(inflight),
            );
        };
        let Some(model) = scanned.model else {
            return fail(
                &state,
                &request_id,
                deployment.as_deref(),
                route,
                started,
                route_error(family, RouteError::WrongType("model")),
                Some(inflight),
            );
        };
        let kind = match model_access(
            &snapshot.routes,
            key.project_id,
            key.allowlist.as_deref(),
            model,
        ) {
            ModelAccess::Allowed => None,
            ModelAccess::NotAllowed => Some(RouteError::ModelNotAllowed),
            ModelAccess::NoRoute => Some(RouteError::ModelNotFound),
        };
        if let Some(kind) = kind {
            return fail(
                &state,
                &request_id,
                deployment.as_deref(),
                route,
                started,
                route_error(family, kind),
                Some(inflight),
            );
        }
    }

    let mut call = ih_core::PreparedCall {
        method: ih_core::Method::POST,
        path_and_query: upstream.base_path.clone(),
        server_name: upstream.server_name.clone(),
        pinned: upstream.pinned,
        headers: allowlisted(&parts.headers),
        content_length: bytes.len() as u64,
        body: bytes,
        timeouts: ih_core::Timeouts {
            connect: upstream.connect_timeout,
            headers: upstream.ttfb_timeout,
            idle: upstream.idle_timeout,
            total_deadline: started + upstream.total_timeout,
        },
        family,
        capability,
    };
    let prepared = match family {
        ProtocolFamily::Openai => state
            .openai
            .as_ref()
            .map(|adapter| adapter.prepare(&mut call)),
        ProtocolFamily::Anthropic => state
            .anthropic
            .as_ref()
            .map(|adapter| adapter.prepare(&mut call)),
    };
    let Some(result) = prepared else {
        return fail(
            &state,
            &request_id,
            deployment.as_deref(),
            route,
            started,
            route_error(family, RouteError::GatewayNotReady),
            Some(inflight),
        );
    };
    if let Err(err) = result {
        let kind = match err {
            ProviderError::Unsupported => RouteError::NotImplemented,
            ProviderError::Header => RouteError::InvalidJson,
        };
        return fail(
            &state,
            &request_id,
            deployment.as_deref(),
            route,
            started,
            route_error(family, kind),
            Some(inflight),
        );
    }
    if call.pinned != upstream.pinned || call.server_name != upstream.server_name {
        return fail(
            &state,
            &request_id,
            deployment.as_deref(),
            route,
            started,
            route_error(family, RouteError::UpstreamConnect),
            Some(inflight),
        );
    }
    if call
        .path_and_query
        .bytes()
        .any(|byte| byte == b'\r' || byte == b'\n' || byte == b' ')
    {
        return fail(
            &state,
            &request_id,
            deployment.as_deref(),
            route,
            started,
            route_error(family, RouteError::InvalidJson),
            Some(inflight),
        );
    }

    let headers = header_pairs(&call.headers);
    let head = request_head(
        upstream,
        call.method.as_str(),
        &call.path_and_query,
        &headers,
        call.body.len(),
    );
    let opened = match pool.send(upstream, &head, &call.body, started).await {
        Ok(opened) => opened,
        Err(UpstreamError::Timeout) => {
            return fail(
                &state,
                &request_id,
                deployment.as_deref(),
                route,
                started,
                route_error(family, RouteError::UpstreamTimeout),
                Some(inflight),
            )
        }
        Err(UpstreamError::Io) => {
            return fail(
                &state,
                &request_id,
                deployment.as_deref(),
                route,
                started,
                route_error(family, RouteError::UpstreamConnect),
                Some(inflight),
            )
        }
    };

    state.metrics.observe_overhead(route, opened.overhead);
    state.metrics.observe_ttfb(route, opened.ttfb);
    state.metrics.set_pool_idle(pool.idle_count());
    remember_snapshot(&state);

    let status = opened.status;
    let mut builder = Response::builder()
        .status(status)
        .header("x-request-id", &request_id);
    for (name, value) in &opened.headers {
        if hop_by_hop(name) || name == "content-length" {
            continue;
        }
        builder = builder.header(name, value);
    }
    let Some(conn) = opened.conn else {
        state
            .metrics
            .observe_duration(route, status, started.elapsed());
        access_log(
            &request_id,
            deployment.as_deref(),
            status,
            started.elapsed(),
        );
        drop(inflight);
        return builder
            .body(RespBody::full(Bytes::new()))
            .expect("response");
    };

    let body = spawn_stream(
        conn,
        Arc::clone(pool),
        opened.mode,
        opened.reusable,
        upstream.idle_timeout,
        started + upstream.total_timeout,
        Done {
            status,
            started,
            request_id: request_id.clone(),
            deployment_id: deployment,
            route,
            stream_error: stream_error(family),
            metrics: Arc::clone(&state.metrics),
            inflight: Some(inflight),
        },
    );
    builder.body(body).expect("response")
}

fn route_label(family: ProtocolFamily, capability: ih_core::Capability) -> &'static str {
    match (family, capability) {
        (ProtocolFamily::Openai, ih_core::Capability::TextEmbeddings) => "/v1/embeddings",
        (ProtocolFamily::Anthropic, capability) if capability == ih_core::COUNT_TOKENS => {
            "/v1/messages/count_tokens"
        }
        (ProtocolFamily::Anthropic, _) => "/v1/messages",
        _ => "/v1/chat/completions",
    }
}

pub(crate) fn admit(
    state: &State,
    headers: &HeaderMap,
    family: ProtocolFamily,
) -> Result<Option<AuthenticatedKey>, ErrorBody> {
    if state.keys.enforces() {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or(Duration::ZERO)
            .as_secs() as i64;
        return match presented_secret(headers)
            .and_then(|token| state.keys.authenticate(&token, now))
        {
            Some(key) => Ok(Some(key)),
            None => Err(route_error(family, RouteError::InvalidApiKey)),
        };
    }
    if let Some(key) = &state.gateway_key {
        return match presented_secret(headers) {
            Some(secret) if key.matches(&secret) => Ok(None),
            _ => Err(route_error(family, RouteError::InvalidApiKey)),
        };
    }
    Ok(None)
}

fn body_max(capability: ih_core::Capability) -> usize {
    if capability == ih_core::Capability::TextEmbeddings {
        EMBEDDINGS_BODY_MAX
    } else {
        CHAT_BODY_MAX
    }
}

fn stream_error(family: ProtocolFamily) -> &'static [u8] {
    match family {
        ProtocolFamily::Openai => openai_upstream_sse_error(),
        ProtocolFamily::Anthropic => anthropic_upstream_sse_error(),
    }
}

fn remember_snapshot(state: &State) {
    let Some(snapshot) = &state.snapshot else {
        return;
    };
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_secs() as i64;
    let age = now.saturating_sub(snapshot.compiled_at.timestamp());
    state
        .metrics
        .set_snapshot(snapshot.revision, Duration::from_secs(age as u64));
}

fn fail(
    state: &State,
    request_id: &str,
    deployment_id: Option<&str>,
    route: &'static str,
    started: Instant,
    err: ih_core::ErrorBody,
    inflight: Option<Inflight>,
) -> Response<RespBody> {
    state
        .metrics
        .observe_duration(route, err.status, started.elapsed());
    access_log(request_id, deployment_id, err.status, started.elapsed());
    drop(inflight);
    error_response(&err, request_id)
}

enum ReadFail {
    TooLarge,
    Io,
}

async fn read_body(body: Incoming, limit: usize) -> Result<Bytes, ReadFail> {
    let mut out = Vec::new();
    let mut body = body;
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|_| ReadFail::Io)?;
        if let Some(data) = frame.data_ref() {
            if out.len().saturating_add(data.len()) > limit {
                return Err(ReadFail::TooLarge);
            }
            out.extend_from_slice(data);
        }
    }
    Ok(Bytes::from(out))
}

pub fn request_id(headers: &HeaderMap) -> String {
    if let Some(value) = headers
        .get("x-request-id")
        .and_then(|value| value.to_str().ok())
    {
        if (1..=128).contains(&value.len())
            && value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        {
            return value.to_string();
        }
    }
    uuid::Uuid::now_v7().to_string()
}

fn encoding_rejected(headers: &HeaderMap) -> bool {
    headers
        .get("content-encoding")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| !value.trim().eq_ignore_ascii_case("identity"))
}

fn content_length_too_big(headers: &HeaderMap, limit: usize) -> bool {
    headers
        .get("content-length")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .is_some_and(|length| length > limit as u64)
}

fn allowlisted(headers: &HeaderMap) -> ih_core::HeaderMap {
    let mut out = ih_core::HeaderMap::new();
    for name in ALLOW {
        if let Some(value) = headers.get(*name).and_then(|value| value.to_str().ok()) {
            if value.bytes().any(|byte| byte == b'\r' || byte == b'\n') {
                continue;
            }
            if let Ok(value) = HeaderValue::from_str(value) {
                out.insert(*name, value);
            }
        }
    }
    out
}

fn header_pairs(headers: &ih_core::HeaderMap) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for (name, value) in headers {
        if let Ok(value) = value.to_str() {
            out.push((name.as_str().to_string(), value.to_string()));
        }
    }
    out
}

fn hop_by_hop(name: &str) -> bool {
    matches!(
        name,
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "proxy-connection"
            | "te"
            | "trailer"
            | "trailers"
            | "transfer-encoding"
            | "upgrade"
    )
}
