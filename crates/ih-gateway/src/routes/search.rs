//! `POST /v1/search` and `POST /v1/search/{tool}`.
//! The body is the unified search document. The tool name selects a route
//! whose capability is `search.query`.

use crate::body::{access_log, Inflight, LogIds, RespBody};
use crate::config::{snapshot_is_known, State};
use crate::pool::{release_complete, request_head, BodyMode, Buffered};
use crate::router::error_response;
use crate::routes::chat::{
    admit, allowlist_error, content_length_too_big, drain, encoding_rejected, read_body,
    request_id, ReadFail,
};
use bytes::Bytes;
use hyper::body::Incoming;
use hyper::{Request, Response, StatusCode};
use ih_core::{
    build_search, choose, find_route, normalize_search_response, parse_search_body, route_error,
    shaped_error, BreakerState, Charge, Deny, DeploymentFamily, ErrorBody, ErrorShape, Pick,
    ProtocolFamily, RouteError, SearchBuildError, DEPLOYMENT_INFLIGHT, MAX_INFLIGHT,
};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

const BODY_MAX: usize = 64 * 1024;
const RESPONSE_MAX: usize = 1024 * 1024;
const ROUTE: &str = ih_providers_search::SEARCH;

pub async fn serve(request: Request<Incoming>, state: Arc<State>) -> Response<RespBody> {
    let started = Instant::now();
    let path = request.uri().path().to_string();
    let (parts, body) = request.into_parts();
    let request_id = request_id(&parts.headers);
    let shape = ErrorShape::Openai;
    let family = ProtocolFamily::Openai;
    let published = state.published();
    let authed = match admit(&state, published.as_deref(), &parts.headers, shape) {
        Ok(key) => key,
        Err(err) => {
            drain(body, BODY_MAX).await;
            return fail(&state, &request_id, started, err);
        }
    };
    let Some(published) = published else {
        drain(body, BODY_MAX).await;
        return fail(
            &state,
            &request_id,
            started,
            route_error(family, RouteError::GatewayNotReady),
        );
    };
    if !snapshot_is_known(&published.snapshot) {
        drain(body, BODY_MAX).await;
        return fail(
            &state,
            &request_id,
            started,
            route_error(family, RouteError::GatewayNotReady),
        );
    }
    if let Some(key) = &authed {
        let peer = parts
            .extensions
            .get::<crate::server::PeerAddr>()
            .map(|item| item.0.ip());
        let forwarded = parts
            .headers
            .get("x-forwarded-for")
            .and_then(|value| value.to_str().ok());
        if let Some(err) = allowlist_error(&state, &published, key, peer, forwarded, shape) {
            drain(body, BODY_MAX).await;
            return fail(&state, &request_id, started, err);
        }
    }
    if encoding_rejected(&parts.headers) || content_length_too_big(&parts.headers, BODY_MAX) {
        drain(body, BODY_MAX).await;
        let kind = if encoding_rejected(&parts.headers) {
            RouteError::UnsupportedEncoding
        } else {
            RouteError::RequestTooLarge
        };
        return fail(&state, &request_id, started, route_error(family, kind));
    }
    let Some(mut inflight) = Inflight::try_acquire(&state.inflight, &state.metrics, MAX_INFLIGHT)
    else {
        drain(body, BODY_MAX).await;
        return fail(
            &state,
            &request_id,
            started,
            route_error(family, RouteError::Overloaded),
        );
    };
    let bytes = match read_body(body, BODY_MAX).await {
        Ok(bytes) => bytes,
        Err(ReadFail::TooLarge) => {
            return fail(
                &state,
                &request_id,
                started,
                route_error(family, RouteError::RequestTooLarge),
            );
        }
        Err(ReadFail::Io) => {
            return fail(
                &state,
                &request_id,
                started,
                route_error(family, RouteError::InvalidJson),
            );
        }
    };
    let Ok((query, body_tool)) = parse_search_body(&bytes) else {
        return fail(
            &state,
            &request_id,
            started,
            route_error(family, RouteError::WrongType("query")),
        );
    };
    let tool = match tool_name(&path, body_tool.as_deref()) {
        Some(tool) => tool,
        None => {
            return fail(
                &state,
                &request_id,
                started,
                route_error(family, RouteError::WrongType("search_tool_name")),
            );
        }
    };
    if let Some(key) = &authed {
        let kind = match ih_core::model_access(
            &published.snapshot.routes,
            key.project_id,
            key.allowlist.as_deref(),
            &tool,
        ) {
            ih_core::ModelAccess::Allowed => None,
            ih_core::ModelAccess::NotAllowed => Some(RouteError::ModelNotAllowed),
            ih_core::ModelAccess::NoRoute => Some(RouteError::ModelNotFound),
        };
        if let Some(kind) = kind {
            return fail(&state, &request_id, started, route_error(family, kind));
        }
    }
    let project = authed.as_ref().map(|key| key.project_id);
    let Some(route) = find_route(
        &published.routes,
        project,
        &tool,
        ih_core::Capability::SearchQuery,
        DeploymentFamily::Search,
    ) else {
        return fail(
            &state,
            &request_id,
            started,
            route_error(family, RouteError::ModelNotFound),
        );
    };
    if let Some(key) = &authed {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or(Duration::ZERO)
            .as_secs() as i64;
        let charge = Charge {
            org_id: key.org_id.to_string(),
            team_id: key.team_id.to_string(),
            project_id: key.project_id.to_string(),
            key_id: key.key_id.clone(),
            rpm: 1,
            tpm: 0,
            budget_micro_usd: 0,
            price_missing: false,
            now_unix: now,
        };
        match published.limits.admit(&charge) {
            Ok(hold) => inflight.set_hold(hold),
            Err(Deny::Budget) => {
                return fail(
                    &state,
                    &request_id,
                    started,
                    shaped_error(shape, RouteError::Overloaded),
                );
            }
            Err(Deny::Rate { retry_after }) => {
                return fail(
                    &state,
                    &request_id,
                    started,
                    ih_core::rate_limited(family, false, retry_after),
                );
            }
        }
    }
    let gates: Vec<_> = route
        .targets
        .iter()
        .map(|target| {
            let lane = published.lanes.get(&target.deployment_id);
            let open = lane.is_some_and(|lane| {
                lane.breaker
                    .lock()
                    .unwrap_or_else(|err| err.into_inner())
                    .state(Instant::now())
                    == BreakerState::Open
            });
            ih_core::TargetGate {
                blocked: lane.is_none(),
                open,
                probe_busy: false,
                at_cap: lane.is_some_and(|lane| {
                    lane.inflight.load(Ordering::Relaxed) >= DEPLOYMENT_INFLIGHT
                }),
            }
        })
        .collect();
    let (Pick::Use(index) | Pick::Force(index)) =
        choose(route.strategy, &route.targets, &gates, None, 0)
    else {
        return fail(
            &state,
            &request_id,
            started,
            route_error(family, RouteError::Overloaded),
        );
    };
    let target = &route.targets[index];
    let Some(lane) = published.lanes.get(&target.deployment_id) else {
        return fail(
            &state,
            &request_id,
            started,
            route_error(family, RouteError::UpstreamConnect),
        );
    };
    let Some(credential) = published.snapshot.credentials.iter().find(|item| {
        item.id == {
            published
                .snapshot
                .deployments
                .iter()
                .find(|item| item.id == lane.id)
                .map(|item| item.credential_id)
                .unwrap_or(lane.id)
        }
    }) else {
        return fail(
            &state,
            &request_id,
            started,
            route_error(family, RouteError::UpstreamConnect),
        );
    };
    let engine = credential
        .search_engine
        .as_deref()
        .unwrap_or(lane.provider_model.as_str());
    let call = match build_search(
        engine,
        &lane.upstream.base_path,
        credential.secret.expose(),
        &credential.search_options,
        &query,
    ) {
        Ok(call) => call,
        Err(SearchBuildError::UnknownEngine) => {
            return fail(
                &state,
                &request_id,
                started,
                route_error(family, RouteError::NotImplemented),
            );
        }
        Err(_) => {
            return fail(
                &state,
                &request_id,
                started,
                route_error(family, RouteError::WrongType("search")),
            );
        }
    };
    let head = request_head(
        &lane.upstream,
        call.method,
        &call.path_and_query,
        &call.headers,
        call.body.len(),
    );
    let deadline = Instant::now() + route.total;
    let upstream = lane
        .pool
        .send(&head, &call.body, started, route.per_try, deadline)
        .await;
    let upstream = match upstream {
        Ok(upstream) => upstream,
        Err(_) => {
            return fail(
                &state,
                &request_id,
                started,
                route_error(family, RouteError::UpstreamConnect),
            );
        }
    };
    let mut mode = upstream.mode;
    let mut conn = upstream.conn;
    let read = if let Some(socket) = conn.as_mut() {
        socket
            .buffer_error(
                &mut mode,
                RESPONSE_MAX,
                lane.upstream.idle_timeout,
                deadline,
            )
            .await
    } else {
        Ok(Buffered::Fits(Bytes::new()))
    };
    let raw = match read {
        Ok(Buffered::Fits(bytes)) => bytes,
        Ok(Buffered::Overflow(_)) => {
            if let Some(socket) = conn.take() {
                release_complete(&lane.pool, socket, false);
            }
            return fail(
                &state,
                &request_id,
                started,
                route_error(family, RouteError::RequestTooLarge),
            );
        }
        Err(_) => {
            return fail(
                &state,
                &request_id,
                started,
                route_error(family, RouteError::UpstreamTimeout),
            );
        }
    };
    if let Some(socket) = conn.take() {
        let reusable = upstream.reusable && matches!(mode, BodyMode::Length(0) | BodyMode::Close);
        release_complete(&lane.pool, socket, reusable && upstream.status < 500);
    }
    let status = if (200..300).contains(&upstream.status) {
        StatusCode::OK
    } else {
        StatusCode::from_u16(upstream.status).unwrap_or(StatusCode::BAD_GATEWAY)
    };
    let response_body = if status == StatusCode::OK {
        Bytes::from(normalize_search_response(&raw, query.max_results))
    } else {
        raw
    };
    if let Some(key) = &authed {
        if let Ok(request_uuid) = Uuid::parse_str(&request_id) {
            state.usage.try_record(
                ih_core::UsageRecord {
                    request_id: request_uuid,
                    created_at_unix: SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .unwrap_or(Duration::ZERO)
                        .as_secs() as i64,
                    org_id: key.org_id,
                    team_id: key.team_id,
                    project_id: key.project_id,
                    key_id_b64: key.key_id.clone(),
                    public_model: tool,
                    capability: "search.query".into(),
                    status: if status.is_success() { "ok" } else { "error" }.into(),
                    http_status: status.as_u16(),
                    usage: ih_core::Usage {
                        input_tokens: 0,
                        output_tokens: 0,
                        cache_read_tokens: 0,
                        cache_write_tokens: 0,
                        images: 0,
                        pixels: 0,
                        seconds: 0,
                        pages: 0,
                        characters: 0,
                        source: ih_core::UsageSource::Provider,
                    },
                    cost_micro_usd: None,
                    latency_ms: started.elapsed().as_millis() as u64,
                    stream: false,
                },
                None,
            );
        }
    }
    state
        .metrics
        .observe_duration(ROUTE, status.as_u16(), started.elapsed());
    access_log(
        &request_id,
        &LogIds::default(),
        Some(&lane.id.to_string()),
        status.as_u16(),
        started.elapsed(),
    );
    drop(inflight);
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .header("x-request-id", request_id)
        .body(RespBody::full(response_body))
        .expect("search response")
}

fn tool_name(path: &str, body_tool: Option<&str>) -> Option<String> {
    if let Some(rest) = path.strip_prefix(ih_providers_search::SEARCH_TOOL) {
        return ih_core::single_segment(rest);
    }
    if path == ih_providers_search::SEARCH {
        return body_tool
            .map(str::to_string)
            .filter(|name| !name.is_empty());
    }
    None
}

fn fail(state: &State, request_id: &str, started: Instant, err: ErrorBody) -> Response<RespBody> {
    state
        .metrics
        .observe_duration(ROUTE, err.status, started.elapsed());
    error_response(&err, request_id)
}
