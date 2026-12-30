//! Forward chat, messages, count_tokens, and embeddings.
//! The scanned body is forwarded. The model token is rebuilt when the
//! provider model differs.

use crate::body::{
    access_log, collect_body, spawn_stream, CollectError, DeploymentPermit, Done, Inflight, LogIds,
    RespBody, StreamMeter,
};
use crate::config::{presented_secret, snapshot_is_known, Lane, Published, State};
use crate::otel::SpanHandle;
use crate::pool::{release_complete, request_head, BodyMode, Buffered, UpstreamError};
use crate::router::error_response;
use crate::usage::BodyJob;
use bytes::Bytes;
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::{HeaderMap, Request, Response};
use ih_core::{
    anthropic_upstream_sse_error, choose, classify_status, find_route, find_route_in_projects,
    include_usage_edit, model_access, model_token, openai_upstream_sse_error, rate_limited,
    route_error, scan, shaped_error, splice_edits, start_another, tpm_estimate,
    vertex_chat_to_responses, vertex_embed_body, vertex_embed_path, vertex_embed_to_openai,
    vertex_is_muse, vertex_muse_path, vertex_responses_to_chat, vertex_upstream_model,
    AttemptClass, AuthenticatedKey, BreakerState, Charge, CompiledRoute, CredentialProvider, Deny,
    DeploymentFamily, ErrorBody, ErrorShape, HeaderValue, LimitScopeType, ModelAccess,
    OrganizationRequestBodyRetention, Pick, ProtocolFamily, ProviderAdapter, ProviderError,
    RequestMeta, RouteError, Scan, ScanError, TargetGate, Usage, UsageParser, UsageSource,
    CHAT_BODY_MAX, DEPLOYMENT_INFLIGHT, EMBEDDINGS_BODY_MAX, ERROR_BODY_MAX, MAX_INFLIGHT,
};
use ih_providers_anthropic::AnthropicAdapter;
use ih_providers_openai::OpenAiAdapter;
use std::net::IpAddr;
use std::ops::Range;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

const ALLOW: &[&str] = &[
    "content-type",
    "accept",
    "anthropic-version",
    "anthropic-beta",
];

const DRAIN_TIMEOUT: Duration = Duration::from_secs(1);

struct ProbeGuard {
    lane: Arc<Lane>,
    active: bool,
}

impl ProbeGuard {
    fn settle(&mut self) {
        self.active = false;
    }
}

impl Drop for ProbeGuard {
    fn drop(&mut self) {
        if self.active {
            self.lane
                .breaker
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .cancel_probe();
        }
    }
}

struct Saved429 {
    headers: Vec<(String, String)>,
    body: Bytes,
    retry_after: Option<u64>,
    overhead: Duration,
    ttfb: Duration,
    deployment_id: String,
}

/// What one request carries to every exit: the ids a log line may print, the
/// metadata row it may write, and its root span.
struct Ctx {
    ids: LogIds,
    meta: Option<RequestMeta>,
    span: Option<SpanHandle>,
    /// Server-generated billing id. The client `x-request-id` is only a
    /// correlation header and is never the usage idempotency key.
    billing: Uuid,
}

impl Ctx {
    fn new(state: &State, request_id: &str, family: ProtocolFamily, route: &'static str) -> Self {
        let mut span = state.tracer.start(route);
        if let Some(span) = span.as_mut() {
            span.attribute("request_id", request_id.to_string());
            span.attribute("protocol", protocol_name(family));
        }
        Self {
            ids: LogIds::default(),
            meta: None,
            span,
            billing: Uuid::now_v7(),
        }
    }

    fn note_key(
        &mut self,
        state: &State,
        key: &AuthenticatedKey,
        _request_id: &str,
        family: ProtocolFamily,
        route: &'static str,
    ) {
        self.ids = LogIds {
            org_id: Some(key.org_id.to_string()),
            project_id: Some(key.project_id.to_string()),
            key_id: Some(key.key_id.clone()),
            model: None,
        };
        if let Some(span) = self.span.as_mut() {
            span.attribute("org_id", key.org_id.to_string());
            span.attribute("project_id", key.project_id.to_string());
            span.attribute("key_id", key.key_id.clone());
        }
        if !sampled(state.sample_rate) {
            return;
        }
        let request_id = self.billing;
        self.meta = Some(RequestMeta {
            request_id,
            created_at_unix: now_unix(),
            org_id: key.org_id,
            team_id: key.team_id,
            project_id: key.project_id,
            key_id_b64: key.key_id.clone(),
            protocol: protocol_name(family).to_string(),
            route: route.to_string(),
            public_model: None,
            status: "ok".into(),
            http_status: None,
            latency_ms: None,
            ttfb_ms: None,
            stream: false,
            error_code: None,
            body_object_key: None,
        });
    }

    fn note_model(&mut self, model: &str) {
        let name = model.to_string();
        self.ids.model = Some(name.clone());
        if let Some(meta) = self.meta.as_mut() {
            meta.public_model = Some(name);
        }
    }

    fn note_status(&mut self, status: u16) {
        if let Some(span) = self.span.as_mut() {
            span.attribute("status", status.to_string());
        }
    }

    fn meta_for(&self, status: u16, ttfb: Duration, stream: bool) -> Option<RequestMeta> {
        let mut meta = self.meta.clone()?;
        meta.stream = stream;
        meta.status = if status < 400 { "ok" } else { "error" }.into();
        meta.http_status = Some(i32::from(status));
        meta.ttfb_ms = Some(ttfb.as_millis() as i32);
        meta.error_code = (status >= 400).then(|| format!("upstream_{status}"));
        Some(meta)
    }
}

fn protocol_name(family: ProtocolFamily) -> &'static str {
    match family {
        ProtocolFamily::Openai => "openai",
        ProtocolFamily::Anthropic => "anthropic",
    }
}

pub(crate) fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_secs() as i64
}

fn sampled(rate: f64) -> bool {
    if rate >= 1.0 {
        return true;
    }
    if rate <= 0.0 {
        return false;
    }
    let mut state = rng_seed();
    (xorshift(&mut state) as f64) / (u64::MAX as f64) < rate
}

/// The stable `code` every gateway error body carries. Upstream bodies are
/// never read for this.
fn error_code(err: &ErrorBody) -> Option<String> {
    let text = std::str::from_utf8(&err.json).ok()?;
    let rest = text.split("\"code\":\"").nth(1)?;
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

fn retain_body(
    state: &State,
    published: &Published,
    key: &AuthenticatedKey,
    request_id: Uuid,
    headers: &HeaderMap,
    bytes: &Bytes,
) {
    if !state.usage.bodies_enabled() {
        return;
    }
    let retained = published.snapshot.organizations.iter().any(|org| {
        org.id == key.org_id
            && matches!(
                org.request_body_retention,
                OrganizationRequestBodyRetention::Redacted
            )
    });
    if !retained {
        return;
    }
    let mut secrets = Vec::new();
    if let Some(secret) = presented_secret(headers) {
        secrets.push(secret);
    }
    for credential in published
        .snapshot
        .credentials
        .iter()
        .filter(|item| item.org_id == key.org_id)
    {
        secrets.push(credential.secret.expose().to_string());
    }
    state.usage.try_body(BodyJob {
        request_id,
        created_at_unix: now_unix(),
        org_id: key.org_id,
        body: bytes.clone(),
        secrets,
    });
}

pub async fn forward(
    request: Request<Incoming>,
    state: Arc<State>,
    family: ProtocolFamily,
    capability: ih_core::Capability,
    route: &'static str,
) -> Response<RespBody> {
    let started = Instant::now();
    let route_name = route;
    let (parts, body) = request.into_parts();
    let body_limit = body_max(capability);
    let request_id = request_id(&parts.headers);
    let mut ctx = Ctx::new(&state, &request_id, family, route_name);
    let published = state.published();
    let early_deployment = deployment_label(published.as_deref());
    let authed = match admit(
        &state,
        published.as_deref(),
        &parts.headers,
        ErrorShape::from(family),
    ) {
        Ok(key) => key,
        Err(err) => {
            drain(body, body_limit).await;
            return fail(
                &mut ctx,
                &state,
                &request_id,
                early_deployment.as_deref(),
                route_name,
                started,
                err,
                None,
            );
        }
    };
    if let Some(key) = &authed {
        ctx.note_key(&state, key, &request_id, family, route_name);
    }

    let Some(published) = published else {
        drain(body, body_limit).await;
        return fail(
            &mut ctx,
            &state,
            &request_id,
            None,
            route_name,
            started,
            route_error(family, RouteError::GatewayNotReady),
            None,
        );
    };
    if !snapshot_is_known(&published.snapshot) {
        drain(body, body_limit).await;
        return fail(
            &mut ctx,
            &state,
            &request_id,
            early_deployment.as_deref(),
            route_name,
            started,
            route_error(family, RouteError::GatewayNotReady),
            None,
        );
    }
    remember(&state, &published);

    let peer = parts
        .extensions
        .get::<crate::server::PeerAddr>()
        .map(|item| item.0.ip());
    let forwarded = parts
        .headers
        .get("x-forwarded-for")
        .and_then(|value| value.to_str().ok());
    let open_projects = if let Some(key) = &authed {
        let open = open_project_ids(&state, &published, key, peer, forwarded);
        if open.is_empty() {
            drain(body, body_limit).await;
            return fail(
                &mut ctx,
                &state,
                &request_id,
                early_deployment.as_deref(),
                route_name,
                started,
                shaped_error(ErrorShape::from(family), RouteError::Forbidden),
                None,
            );
        }
        open
    } else {
        Vec::new()
    };

    if encoding_rejected(&parts.headers) {
        drain(body, body_limit).await;
        return fail(
            &mut ctx,
            &state,
            &request_id,
            early_deployment.as_deref(),
            route_name,
            started,
            route_error(family, RouteError::UnsupportedEncoding),
            None,
        );
    }
    if content_length_too_big(&parts.headers, body_limit) {
        return fail(
            &mut ctx,
            &state,
            &request_id,
            early_deployment.as_deref(),
            route_name,
            started,
            route_error(family, RouteError::RequestTooLarge),
            None,
        );
    }
    let Some(mut inflight) = Inflight::try_acquire(&state.inflight, &state.metrics, MAX_INFLIGHT)
    else {
        drain(body, body_limit).await;
        return fail(
            &mut ctx,
            &state,
            &request_id,
            early_deployment.as_deref(),
            route_name,
            started,
            route_error(family, RouteError::Overloaded),
            None,
        );
    };
    let bytes = match read_body(body, body_limit).await {
        Ok(bytes) => bytes,
        Err(ReadFail::TooLarge) => {
            return fail(
                &mut ctx,
                &state,
                &request_id,
                early_deployment.as_deref(),
                route_name,
                started,
                route_error(family, RouteError::RequestTooLarge),
                Some(inflight),
            )
        }
        Err(ReadFail::Io) => {
            return fail(
                &mut ctx,
                &state,
                &request_id,
                early_deployment.as_deref(),
                route_name,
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
                &mut ctx,
                &state,
                &request_id,
                early_deployment.as_deref(),
                route_name,
                started,
                route_error(family, kind),
                Some(inflight),
            );
        }
    };
    let Some(model) = scanned.model else {
        return fail(
            &mut ctx,
            &state,
            &request_id,
            early_deployment.as_deref(),
            route_name,
            started,
            route_error(family, RouteError::WrongType("model")),
            Some(inflight),
        );
    };
    ctx.note_model(model);
    if let Some(key) = &authed {
        let kind = match model_access(
            &published.snapshot.routes,
            &open_projects,
            key.allowlist.as_deref(),
            model,
        ) {
            ModelAccess::Allowed => None,
            ModelAccess::NotAllowed => Some(RouteError::ModelNotAllowed),
            ModelAccess::NoRoute => Some(RouteError::ModelNotFound),
        };
        if let Some(kind) = kind {
            return fail(
                &mut ctx,
                &state,
                &request_id,
                early_deployment.as_deref(),
                route_name,
                started,
                route_error(family, kind),
                Some(inflight),
            );
        }
    }
    let Some(route) = (if authed.is_some() {
        find_route_in_projects(
            &published.routes,
            &open_projects,
            model,
            capability,
            as_deployment(family),
        )
    } else {
        find_route(
            &published.routes,
            None,
            model,
            capability,
            as_deployment(family),
        )
    }) else {
        return fail(
            &mut ctx,
            &state,
            &request_id,
            early_deployment.as_deref(),
            route_name,
            started,
            route_error(family, RouteError::ModelNotFound),
            Some(inflight),
        );
    };

    let mut rng = rng_seed();
    let first_roll = xorshift(&mut rng);
    let mut reuse_roll = Some(first_roll);
    if let Err(err) = apply_limits(
        &state,
        &published,
        family,
        &mut inflight,
        LimitRequest {
            authed: authed.as_ref(),
            route,
            bytes: &bytes,
            scanned: &scanned,
        },
    ) {
        return fail(
            &mut ctx,
            &state,
            &request_id,
            early_deployment.as_deref(),
            route_name,
            started,
            err,
            Some(inflight),
        );
    }

    if let Some(key) = &authed {
        retain_body(&state, &published, key, ctx.billing, &parts.headers, &bytes);
    }

    let output_estimate = scanned
        .max_completion_tokens
        .or(scanned.max_tokens)
        .unwrap_or(256);
    let meter = Meter {
        authed: authed.as_ref(),
        model,
        capability,
        estimated: crate::usage::estimated_usage(bytes.len() as u64, output_estimate),
        project_id: route.project_id,
    };
    let model_owned = model.to_string();
    let model_span = scanned.model_span.clone();
    let deadline = started + route.total;
    let max_attempts = route.max_attempts;
    let per_try = route.per_try;
    let strategy = route.strategy;
    let targets = route.targets.clone();
    let mut attempts = 0u8;
    let mut blocked = Vec::new();
    let mut skip_cap = Vec::new();
    let mut skip_probe = Vec::new();
    let mut after_position = None;
    let mut previous_retry = false;
    let mut give_up = RouteError::Overloaded;
    let mut saved_429: Option<Saved429> = None;

    loop {
        if attempts > 0
            && deadline.saturating_duration_since(Instant::now()) < Duration::from_secs(1)
        {
            if let Some(saved) = saved_429.take() {
                return commit_full(
                    &mut ctx,
                    &state,
                    &published,
                    route_name,
                    &request_id,
                    started,
                    saved.deployment_id,
                    saved.overhead,
                    saved.ttfb,
                    429,
                    &saved.headers,
                    clamp_retry_after(saved.retry_after, deadline),
                    saved.body,
                    inflight,
                    &meter,
                    family,
                );
            }
            return fail(
                &mut ctx,
                &state,
                &request_id,
                early_deployment.as_deref(),
                route_name,
                started,
                route_error(family, give_up),
                Some(inflight),
            );
        }
        let gates = target_gates(&published, &targets, &blocked, &skip_cap, &skip_probe);
        let roll = reuse_roll.take().unwrap_or_else(|| xorshift(&mut rng));
        let pick = choose(strategy, &targets, &gates, after_position, roll);
        let (index, force) = match pick {
            Pick::Use(index) => (index, false),
            Pick::Force(index) => (index, true),
            Pick::None => {
                if let Some(saved) = saved_429.take() {
                    return commit_full(
                        &mut ctx,
                        &state,
                        &published,
                        route_name,
                        &request_id,
                        started,
                        saved.deployment_id,
                        saved.overhead,
                        saved.ttfb,
                        429,
                        &saved.headers,
                        clamp_retry_after(saved.retry_after, deadline),
                        saved.body,
                        inflight,
                        &meter,
                        family,
                    );
                }
                let kind = if attempts == 0 {
                    RouteError::Overloaded
                } else {
                    give_up
                };
                return fail(
                    &mut ctx,
                    &state,
                    &request_id,
                    early_deployment.as_deref(),
                    route_name,
                    started,
                    route_error(family, kind),
                    Some(inflight),
                );
            }
        };
        let target = &targets[index];
        let Some(lane) = published.lanes.get(&target.deployment_id).cloned() else {
            return fail(
                &mut ctx,
                &state,
                &request_id,
                early_deployment.as_deref(),
                route_name,
                started,
                route_error(family, RouteError::GatewayNotReady),
                Some(inflight),
            );
        };
        let mut guard = None;
        {
            let mut breaker = lane.breaker.lock().unwrap_or_else(|err| err.into_inner());
            let now = Instant::now();
            let open_state = breaker.state(now);
            if breaker.probe_busy() && (force || open_state != BreakerState::Closed) {
                skip_probe.push(lane.id);
                continue;
            }
            if force || open_state == BreakerState::HalfOpen {
                breaker.begin_probe();
                guard = Some(ProbeGuard {
                    lane: Arc::clone(&lane),
                    active: true,
                });
            }
        }
        let Some(permit) = DeploymentPermit::try_acquire(&lane.inflight, DEPLOYMENT_INFLIGHT)
        else {
            drop(guard);
            skip_cap.push(lane.id);
            continue;
        };
        if force {
            state.metrics.add_circuit_forced();
        }
        if attempts > 0 && previous_retry {
            let cap = if attempts == 1 { 20 } else { 50 };
            let pause = xorshift(&mut rng) % (cap + 1);
            tokio::time::sleep(Duration::from_millis(pause)).await;
            if deadline.saturating_duration_since(Instant::now()) < Duration::from_secs(1) {
                drop(permit);
                drop(guard);
                if let Some(saved) = saved_429.take() {
                    return commit_full(
                        &mut ctx,
                        &state,
                        &published,
                        route_name,
                        &request_id,
                        started,
                        saved.deployment_id,
                        saved.overhead,
                        saved.ttfb,
                        429,
                        &saved.headers,
                        clamp_retry_after(saved.retry_after, deadline),
                        saved.body,
                        inflight,
                        &meter,
                        family,
                    );
                }
                return fail(
                    &mut ctx,
                    &state,
                    &request_id,
                    Some(&lane.upstream.deployment_id),
                    route_name,
                    started,
                    route_error(family, give_up),
                    Some(inflight),
                );
            }
        }
        let vertex = lane.upstream.provider == CredentialProvider::VertexAi;
        let muse = vertex && vertex_is_muse(&lane.provider_model);
        let embed = vertex && capability == ih_core::Capability::TextEmbeddings;
        let upstream_model = if vertex {
            vertex_upstream_model(&lane.provider_model)
        } else {
            lane.provider_model.clone()
        };
        let mut edits: Vec<(Range<usize>, Vec<u8>)> = Vec::new();
        if upstream_model != model_owned {
            let Some(span) = model_span.clone() else {
                return fail(
                    &mut ctx,
                    &state,
                    &request_id,
                    Some(&lane.upstream.deployment_id),
                    route_name,
                    started,
                    route_error(family, RouteError::InvalidJson),
                    Some(inflight),
                );
            };
            edits.push((span, model_token(&upstream_model).into_bytes()));
        }
        if family == ProtocolFamily::Openai {
            if let Some((span, text)) = include_usage_edit(&bytes, &scanned) {
                edits.push((span, text.to_vec()));
            }
        }
        let upstream_body = if edits.is_empty() {
            bytes.clone()
        } else {
            Bytes::from(splice_edits(&bytes, &edits))
        };
        let mut call = ih_core::PreparedCall {
            method: ih_core::Method::POST,
            path_and_query: lane.upstream.base_path.clone(),
            server_name: lane.upstream.server_name.clone(),
            pinned: lane.upstream.pinned,
            headers: allowlisted(&parts.headers),
            content_length: upstream_body.len() as u64,
            body: upstream_body,
            timeouts: ih_core::Timeouts {
                connect: lane.upstream.connect_timeout,
                headers: per_try,
                idle: lane.upstream.idle_timeout,
                total_deadline: deadline,
            },
            family,
            capability,
        };
        let api_key = match crate::vertex_auth::upstream_bearer(
            lane.upstream.provider,
            &lane.upstream.api_key,
            &lane.token,
        )
        .await
        {
            Ok(secret) => secret,
            Err(()) => {
                return fail(
                    &mut ctx,
                    &state,
                    &request_id,
                    Some(&lane.upstream.deployment_id),
                    route_name,
                    started,
                    route_error(family, RouteError::UpstreamConnect),
                    Some(inflight),
                );
            }
        };
        let prepared = match family {
            ProtocolFamily::Openai => OpenAiAdapter::new(api_key).prepare(&mut call),
            ProtocolFamily::Anthropic => {
                AnthropicAdapter::new(api_key, lane.version_default.clone()).prepare(&mut call)
            }
        };
        if let Err(err) = prepared {
            let kind = match err {
                ProviderError::Unsupported => RouteError::NotImplemented,
                ProviderError::Header => RouteError::InvalidJson,
            };
            return fail(
                &mut ctx,
                &state,
                &request_id,
                Some(&lane.upstream.deployment_id),
                route_name,
                started,
                route_error(family, kind),
                Some(inflight),
            );
        }
        if muse {
            let Some(path) = vertex_muse_path(&lane.upstream.base_path) else {
                return fail(
                    &mut ctx,
                    &state,
                    &request_id,
                    Some(&lane.upstream.deployment_id),
                    route_name,
                    started,
                    route_error(family, RouteError::NotImplemented),
                    Some(inflight),
                );
            };
            let Some(translated) = vertex_chat_to_responses(&call.body, &lane.provider_model)
            else {
                return fail(
                    &mut ctx,
                    &state,
                    &request_id,
                    Some(&lane.upstream.deployment_id),
                    route_name,
                    started,
                    route_error(family, RouteError::InvalidJson),
                    Some(inflight),
                );
            };
            call.path_and_query = path;
            call.body = Bytes::from(translated);
            call.content_length = call.body.len() as u64;
        }
        if embed {
            let Some((batch, translated)) = vertex_embed_body(&call.body, &upstream_model) else {
                return fail(
                    &mut ctx,
                    &state,
                    &request_id,
                    Some(&lane.upstream.deployment_id),
                    route_name,
                    started,
                    route_error(family, RouteError::InvalidJson),
                    Some(inflight),
                );
            };
            let Some(path) = vertex_embed_path(&lane.upstream.base_path, &upstream_model, batch)
            else {
                return fail(
                    &mut ctx,
                    &state,
                    &request_id,
                    Some(&lane.upstream.deployment_id),
                    route_name,
                    started,
                    route_error(family, RouteError::NotImplemented),
                    Some(inflight),
                );
            };
            call.path_and_query = path;
            call.body = Bytes::from(translated);
            call.content_length = call.body.len() as u64;
        }
        if call.pinned != lane.upstream.pinned || call.server_name != lane.upstream.server_name {
            return fail(
                &mut ctx,
                &state,
                &request_id,
                Some(&lane.upstream.deployment_id),
                route_name,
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
                &mut ctx,
                &state,
                &request_id,
                Some(&lane.upstream.deployment_id),
                route_name,
                started,
                route_error(family, RouteError::InvalidJson),
                Some(inflight),
            );
        }
        let mut attempt_span = ctx.span.as_ref().and_then(|span| span.child("upstream"));
        if let Some(span) = attempt_span.as_mut() {
            span.attribute("deployment_id", lane.upstream.deployment_id.clone());
        }
        let headers = header_pairs(&call.headers);
        let head = request_head(
            &lane.upstream,
            call.method.as_str(),
            &call.path_and_query,
            &headers,
            call.body.len(),
        );
        attempts = attempts.saturating_add(1);
        let mut opened = match lane
            .pool
            .send(&head, &call.body, started, per_try, deadline)
            .await
        {
            Ok(opened) => opened,
            Err(UpstreamError::Timeout) => {
                breaker_fail(&lane, &mut guard);
                give_up = RouteError::UpstreamTimeout;
                if start_another(
                    attempts,
                    max_attempts,
                    deadline.saturating_duration_since(Instant::now()),
                    AttemptClass::Retry,
                    false,
                    true,
                ) {
                    after_position = Some(target.position);
                    previous_retry = true;
                    continue;
                }
                return fail(
                    &mut ctx,
                    &state,
                    &request_id,
                    Some(&lane.upstream.deployment_id),
                    route_name,
                    started,
                    route_error(family, RouteError::UpstreamTimeout),
                    Some(inflight),
                );
            }
            Err(UpstreamError::Io) => {
                breaker_fail(&lane, &mut guard);
                give_up = RouteError::UpstreamConnect;
                if start_another(
                    attempts,
                    max_attempts,
                    deadline.saturating_duration_since(Instant::now()),
                    AttemptClass::Retry,
                    false,
                    true,
                ) {
                    after_position = Some(target.position);
                    previous_retry = true;
                    continue;
                }
                return fail(
                    &mut ctx,
                    &state,
                    &request_id,
                    Some(&lane.upstream.deployment_id),
                    route_name,
                    started,
                    route_error(family, RouteError::UpstreamConnect),
                    Some(inflight),
                );
            }
        };

        let status = opened.status;
        if let Some(span) = attempt_span.as_mut() {
            span.attribute("status", status.to_string());
            span.attribute("ttfb_ms", opened.ttfb.as_millis().to_string());
        }
        let class = classify_status(status);
        let mut conn = match opened.conn {
            Some(conn) => conn,
            None => {
                return fail(
                    &mut ctx,
                    &state,
                    &request_id,
                    Some(&lane.upstream.deployment_id),
                    route_name,
                    started,
                    route_error(family, RouteError::UpstreamConnect),
                    Some(inflight),
                );
            }
        };
        if class == AttemptClass::Commit {
            breaker_succeed(&lane, &mut guard);
            if matches!(opened.mode, BodyMode::Length(0)) {
                release_complete(&lane.pool, conn, opened.reusable);
                return commit_full(
                    &mut ctx,
                    &state,
                    &published,
                    route_name,
                    &request_id,
                    started,
                    lane.upstream.deployment_id.clone(),
                    opened.overhead,
                    opened.ttfb,
                    status,
                    &opened.headers,
                    None,
                    Bytes::new(),
                    inflight,
                    &meter,
                    family,
                );
            }
            note_upstream(&state, &published, route_name, opened.overhead, opened.ttfb);
            if (muse || embed) && (200..300).contains(&status) {
                let collected = collect_body(
                    conn,
                    &lane.pool,
                    opened.mode,
                    opened.reusable,
                    lane.upstream.idle_timeout,
                    deadline,
                )
                .await;
                let raw = match collected {
                    Ok(raw) => raw,
                    Err(CollectError::Timeout) => {
                        return fail(
                            &mut ctx,
                            &state,
                            &request_id,
                            Some(&lane.upstream.deployment_id),
                            route_name,
                            started,
                            route_error(family, RouteError::UpstreamTimeout),
                            Some(inflight),
                        );
                    }
                    Err(CollectError::Io | CollectError::TooLarge) => {
                        return fail(
                            &mut ctx,
                            &state,
                            &request_id,
                            Some(&lane.upstream.deployment_id),
                            route_name,
                            started,
                            route_error(family, RouteError::UpstreamConnect),
                            Some(inflight),
                        );
                    }
                };
                let translated = if muse {
                    vertex_responses_to_chat(&raw, &model_owned)
                        .map(Bytes::from)
                        .unwrap_or(raw)
                } else {
                    vertex_embed_to_openai(&raw, &model_owned)
                        .map(Bytes::from)
                        .unwrap_or(raw)
                };
                let (headers, body) = if muse && scanned.stream == Some(true) {
                    (
                        replace_header(&opened.headers, "content-type", "text/event-stream"),
                        Bytes::from(chat_as_sse(&translated)),
                    )
                } else {
                    (
                        replace_header(&opened.headers, "content-type", "application/json"),
                        translated,
                    )
                };
                return commit_full(
                    &mut ctx,
                    &state,
                    &published,
                    route_name,
                    &request_id,
                    started,
                    lane.upstream.deployment_id.clone(),
                    opened.overhead,
                    opened.ttfb,
                    status,
                    &headers,
                    None,
                    body,
                    inflight,
                    &meter,
                    family,
                );
            }
            let stream = spawn_stream(
                conn,
                Arc::clone(&lane.pool),
                opened.mode,
                opened.reusable,
                lane.upstream.idle_timeout,
                deadline,
                Bytes::new(),
                Done {
                    status,
                    started,
                    request_id: request_id.clone(),
                    deployment_id: Some(lane.upstream.deployment_id.clone()),
                    route: route_name,
                    stream_error: stream_error(family),
                    metrics: Arc::clone(&state.metrics),
                    inflight: Some(inflight),
                    deployment: Some(permit),
                    ids: ctx.ids.clone(),
                    meta: ctx.meta_for(status, opened.ttfb, true),
                    usage: Some(Arc::clone(&state.usage)),
                    meter: Some(stream_meter(&published, family, &lane, &meter)),
                },
            );
            return upstream_response(status, &opened.headers, &request_id, None, stream);
        }

        let known_overflow =
            matches!(opened.mode, BodyMode::Length(len) if len > ERROR_BODY_MAX as u64);
        if known_overflow {
            if class == AttemptClass::Retry {
                breaker_fail(&lane, &mut guard);
            } else {
                breaker_succeed(&lane, &mut guard);
            }
            note_upstream(&state, &published, route_name, opened.overhead, opened.ttfb);
            let retry_after = if class == AttemptClass::Fallback429 {
                clamp_retry_after(retry_after_value(&opened.headers), deadline)
            } else {
                None
            };
            let stream = spawn_stream(
                conn,
                Arc::clone(&lane.pool),
                opened.mode,
                opened.reusable,
                lane.upstream.idle_timeout,
                deadline,
                Bytes::new(),
                Done {
                    status,
                    started,
                    request_id: request_id.clone(),
                    deployment_id: Some(lane.upstream.deployment_id.clone()),
                    route: route_name,
                    stream_error: stream_error(family),
                    metrics: Arc::clone(&state.metrics),
                    inflight: Some(inflight),
                    deployment: Some(permit),
                    ids: ctx.ids.clone(),
                    meta: ctx.meta_for(status, opened.ttfb, true),
                    usage: Some(Arc::clone(&state.usage)),
                    meter: Some(stream_meter(&published, family, &lane, &meter)),
                },
            );
            return upstream_response(status, &opened.headers, &request_id, retry_after, stream);
        }

        if class == AttemptClass::Retry {
            breaker_fail(&lane, &mut guard);
        } else {
            breaker_succeed(&lane, &mut guard);
        }
        let buffered = conn
            .buffer_error(
                &mut opened.mode,
                ERROR_BODY_MAX,
                lane.upstream.idle_timeout,
                deadline,
            )
            .await;
        match buffered {
            Err(_) => {
                drop(conn);
                give_up = RouteError::UpstreamConnect;
                if start_another(
                    attempts,
                    max_attempts,
                    deadline.saturating_duration_since(Instant::now()),
                    AttemptClass::Retry,
                    false,
                    true,
                ) {
                    after_position = Some(target.position);
                    previous_retry = class == AttemptClass::Retry;
                    if class == AttemptClass::Fallback429 {
                        blocked.push(lane.id);
                        previous_retry = false;
                    }
                    continue;
                }
                return fail(
                    &mut ctx,
                    &state,
                    &request_id,
                    Some(&lane.upstream.deployment_id),
                    route_name,
                    started,
                    route_error(family, RouteError::UpstreamConnect),
                    Some(inflight),
                );
            }
            Ok(Buffered::Overflow(prefix)) => {
                note_upstream(&state, &published, route_name, opened.overhead, opened.ttfb);
                let retry_after = if class == AttemptClass::Fallback429 {
                    clamp_retry_after(retry_after_value(&opened.headers), deadline)
                } else {
                    None
                };
                let stream = spawn_stream(
                    conn,
                    Arc::clone(&lane.pool),
                    opened.mode,
                    opened.reusable,
                    lane.upstream.idle_timeout,
                    deadline,
                    prefix,
                    Done {
                        status,
                        started,
                        request_id: request_id.clone(),
                        deployment_id: Some(lane.upstream.deployment_id.clone()),
                        route: route_name,
                        stream_error: stream_error(family),
                        metrics: Arc::clone(&state.metrics),
                        inflight: Some(inflight),
                        deployment: Some(permit),
                        ids: ctx.ids.clone(),
                        meta: ctx.meta_for(status, opened.ttfb, true),
                        usage: Some(Arc::clone(&state.usage)),
                        meter: Some(stream_meter(&published, family, &lane, &meter)),
                    },
                );
                return upstream_response(
                    status,
                    &opened.headers,
                    &request_id,
                    retry_after,
                    stream,
                );
            }
            Ok(Buffered::Fits(body)) => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                let another = if class == AttemptClass::Fallback429 {
                    blocked.push(lane.id);
                    let gates =
                        target_gates(&published, &targets, &blocked, &skip_cap, &skip_probe);
                    !matches!(
                        choose(
                            strategy,
                            &targets,
                            &gates,
                            after_position,
                            xorshift(&mut rng)
                        ),
                        Pick::None
                    )
                } else {
                    true
                };
                if start_another(attempts, max_attempts, remaining, class, false, another) {
                    drop(conn);
                    if class == AttemptClass::Retry {
                        after_position = Some(target.position);
                        previous_retry = true;
                        give_up = RouteError::UpstreamTimeout;
                    } else {
                        previous_retry = false;
                        saved_429 = Some(Saved429 {
                            headers: opened.headers.clone(),
                            body: body.clone(),
                            retry_after: retry_after_value(&opened.headers),
                            overhead: opened.overhead,
                            ttfb: opened.ttfb,
                            deployment_id: lane.upstream.deployment_id.clone(),
                        });
                    }
                    continue;
                }
                if class == AttemptClass::Fallback429 {
                    blocked.pop();
                }
                release_complete(&lane.pool, conn, opened.reusable);
                let retry_after = if class == AttemptClass::Fallback429 {
                    clamp_retry_after(retry_after_value(&opened.headers), deadline)
                } else {
                    None
                };
                return commit_full(
                    &mut ctx,
                    &state,
                    &published,
                    route_name,
                    &request_id,
                    started,
                    lane.upstream.deployment_id.clone(),
                    opened.overhead,
                    opened.ttfb,
                    status,
                    &opened.headers,
                    retry_after,
                    body,
                    inflight,
                    &meter,
                    family,
                );
            }
        }
    }
}

fn breaker_fail(lane: &Lane, guard: &mut Option<ProbeGuard>) {
    lane.breaker
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .fail(Instant::now());
    if let Some(guard) = guard.as_mut() {
        guard.settle();
    }
}

fn breaker_succeed(lane: &Lane, guard: &mut Option<ProbeGuard>) {
    lane.breaker
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .succeed(Instant::now());
    if let Some(guard) = guard.as_mut() {
        guard.settle();
    }
}

fn target_gates(
    published: &Published,
    targets: &[ih_core::CompiledTarget],
    blocked: &[Uuid],
    skip_cap: &[Uuid],
    skip_probe: &[Uuid],
) -> Vec<TargetGate> {
    let now = Instant::now();
    targets
        .iter()
        .map(|target| {
            let Some(lane) = published.lanes.get(&target.deployment_id) else {
                return TargetGate {
                    blocked: true,
                    open: false,
                    probe_busy: false,
                    at_cap: true,
                };
            };
            let breaker = lane.breaker.lock().unwrap_or_else(|err| err.into_inner());
            let state = breaker.state(now);
            let probe = breaker.probe_busy() || skip_probe.contains(&lane.id);
            TargetGate {
                blocked: blocked.contains(&lane.id),
                open: state == BreakerState::Open,
                probe_busy: probe && state != BreakerState::Closed,
                at_cap: skip_cap.contains(&lane.id)
                    || lane.inflight.load(Ordering::Relaxed) >= DEPLOYMENT_INFLIGHT,
            }
        })
        .collect()
}

fn deployment_label(published: Option<&Published>) -> Option<String> {
    published.and_then(|item| item.lanes.keys().min().map(|id| id.to_string()))
}

fn as_deployment(family: ProtocolFamily) -> DeploymentFamily {
    match family {
        ProtocolFamily::Openai => DeploymentFamily::Openai,
        ProtocolFamily::Anthropic => DeploymentFamily::Anthropic,
    }
}

fn note_upstream(
    state: &State,
    published: &Published,
    route: &str,
    overhead: Duration,
    ttfb: Duration,
) {
    state.metrics.observe_overhead(route, overhead);
    state.metrics.observe_ttfb(route, ttfb);
    let idle = published
        .lanes
        .values()
        .map(|lane| lane.pool.idle_count())
        .sum();
    state.metrics.set_pool_idle(idle);
}

#[allow(clippy::too_many_arguments)]
fn commit_full(
    ctx: &mut Ctx,
    state: &State,
    published: &Published,
    route: &'static str,
    request_id: &str,
    started: Instant,
    deployment_id: String,
    overhead: Duration,
    ttfb: Duration,
    status: u16,
    headers: &[(String, String)],
    retry_after: Option<u64>,
    body: Bytes,
    inflight: Inflight,
    meter: &Meter<'_>,
    family: ProtocolFamily,
) -> Response<RespBody> {
    let meta = ctx.meta_for(status, ttfb, false);
    if status == 429 {
        if let Some(meta) = meta {
            state.usage.try_meta(meta);
        }
    } else {
        note_usage(
            state,
            published,
            &deployment_id,
            family,
            meter,
            ctx.billing,
            status,
            &body,
            started.elapsed(),
            meta,
        );
    }
    note_upstream(state, published, route, overhead, ttfb);
    state
        .metrics
        .observe_duration(route, status, started.elapsed());
    ctx.note_status(status);
    access_log(
        request_id,
        &ctx.ids,
        Some(&deployment_id),
        status,
        started.elapsed(),
    );
    drop(inflight);
    upstream_response(
        status,
        headers,
        request_id,
        retry_after,
        RespBody::full(body),
    )
}

fn upstream_response(
    status: u16,
    headers: &[(String, String)],
    request_id: &str,
    retry_after: Option<u64>,
    body: RespBody,
) -> Response<RespBody> {
    let mut builder = Response::builder()
        .status(status)
        .header("x-request-id", request_id);
    for (name, value) in headers {
        if hop_by_hop(name) || name == "content-length" {
            continue;
        }
        if retry_after.is_some() && name == "retry-after" {
            continue;
        }
        builder = builder.header(name, value);
    }
    if let Some(seconds) = retry_after {
        builder = builder.header("retry-after", seconds.to_string());
    }
    builder.body(body).expect("response")
}

fn retry_after_value(headers: &[(String, String)]) -> Option<u64> {
    headers
        .iter()
        .find(|(name, _)| name == "retry-after")
        .and_then(|(_, value)| value.parse().ok())
}

fn clamp_retry_after(value: Option<u64>, deadline: Instant) -> Option<u64> {
    value.map(|seconds| seconds.min(deadline.saturating_duration_since(Instant::now()).as_secs()))
}

pub(crate) fn xorshift(state: &mut u64) -> u64 {
    let mut x = *state;
    if x == 0 {
        x = 0x9E37_79B9_7F4A_7C15;
    }
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    *state = x;
    x
}

pub(crate) fn rng_seed() -> u64 {
    static SEQ: AtomicU64 = AtomicU64::new(0x1234_5678_9ABC_DEF0);
    SEQ.fetch_add(0x9E37_79B9_7F4A_7C15, Ordering::Relaxed)
        ^ u64::from(std::process::id()).wrapping_shl(32)
}

struct LimitRequest<'a> {
    authed: Option<&'a AuthenticatedKey>,
    route: &'a CompiledRoute,
    bytes: &'a [u8],
    scanned: &'a Scan<'a>,
}

fn apply_limits(
    state: &State,
    published: &Published,
    family: ProtocolFamily,
    inflight: &mut Inflight,
    request: LimitRequest<'_>,
) -> Result<(), ErrorBody> {
    let Some(key) = request.authed else {
        return Ok(());
    };
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_secs() as i64;
    let tpm = tpm_estimate(
        request.bytes.len() as u64,
        request.scanned.max_completion_tokens,
        request.scanned.max_tokens,
    );
    let output_tokens = request
        .scanned
        .max_completion_tokens
        .or(request.scanned.max_tokens)
        .unwrap_or(256);
    let (budget, missing) = budget_charge(
        published,
        key,
        request.route,
        request.bytes.len() as u64,
        output_tokens,
    );
    let charge = Charge {
        org_id: key.org_id.to_string(),
        team_id: project_team(published, request.route.project_id).to_string(),
        project_id: request.route.project_id.to_string(),
        key_id: key.key_id.clone(),
        rpm: 1,
        tpm,
        budget_micro_usd: budget,
        price_missing: missing,
        now_unix: now,
    };
    match published.limits.admit(&charge) {
        Ok(hold) => {
            inflight.set_hold(hold);
            Ok(())
        }
        Err(Deny::Budget) => {
            state.metrics.add_rate_limited();
            Err(rate_limited(family, true, 60))
        }
        Err(Deny::Rate { retry_after }) => {
            state.metrics.add_rate_limited();
            Err(rate_limited(family, false, retry_after))
        }
    }
}

pub(crate) fn budget_charge(
    published: &Published,
    key: &AuthenticatedKey,
    route: &CompiledRoute,
    body_bytes: u64,
    output_tokens: u64,
) -> (u64, bool) {
    let applies = published.snapshot.limits.iter().any(|limit| {
        let same = match limit.scope_type {
            LimitScopeType::Org => uuid_eq(key.org_id, &limit.scope_id),
            LimitScopeType::Team => {
                uuid_eq(project_team(published, route.project_id), &limit.scope_id)
            }
            LimitScopeType::Project => uuid_eq(route.project_id, &limit.scope_id),
            LimitScopeType::Key => limit.scope_id == key.key_id,
        };
        same && (limit.budget_day_micro_usd.is_some() || limit.budget_month_micro_usd.is_some())
    });
    if !applies {
        return (0, false);
    }
    if route.targets.is_empty() {
        return (0, true);
    }
    let mut highest = 0u64;
    for target in &route.targets {
        let Some(charge) = deployment_charge(
            published,
            route,
            target.deployment_id,
            body_bytes,
            output_tokens,
        ) else {
            return (0, true);
        };
        highest = highest.max(charge);
    }
    (highest, false)
}

fn rates_for(
    published: &Published,
    deployment_id: &str,
    capability: ih_core::Capability,
) -> Option<ih_core::PriceRates> {
    let id = Uuid::parse_str(deployment_id).ok()?;
    let deployment = published
        .snapshot
        .deployments
        .iter()
        .find(|item| item.id == id)?;
    let credential = published
        .snapshot
        .credentials
        .iter()
        .find(|item| item.id == deployment.credential_id)?;
    let price = published.snapshot.prices.iter().find(|price| {
        price.provider == credential.provider.to_string()
            && price.provider_model == deployment.provider_model
            && price.capability == capability
    })?;
    Some(ih_core::PriceRates {
        input_micro_usd_per_mtok: price.input_micro_usd_per_mtok,
        output_micro_usd_per_mtok: price.output_micro_usd_per_mtok,
        cache_read_micro_usd_per_mtok: price.cache_read_micro_usd_per_mtok,
        cache_write_micro_usd_per_mtok: price.cache_write_micro_usd_per_mtok,
    })
}

fn deployment_charge(
    published: &Published,
    route: &CompiledRoute,
    deployment_id: Uuid,
    body_bytes: u64,
    output_tokens: u64,
) -> Option<u64> {
    let deployment = published
        .snapshot
        .deployments
        .iter()
        .find(|item| item.id == deployment_id)?;
    let credential = published
        .snapshot
        .credentials
        .iter()
        .find(|item| item.id == deployment.credential_id)?;
    let price = published.snapshot.prices.iter().find(|price| {
        price.provider == credential.provider.to_string()
            && price.provider_model == deployment.provider_model
            && price.capability == route.capability
    })?;
    let input_rate = price.input_micro_usd_per_mtok.unwrap_or(0);
    let output_rate = price.output_micro_usd_per_mtok.unwrap_or(0);
    Some(ceil_micro(body_bytes / 4, input_rate) + ceil_micro(output_tokens, output_rate))
}

fn uuid_eq(id: Uuid, scope: &str) -> bool {
    let mut buf = [0u8; 36];
    id.hyphenated().encode_lower(&mut buf) == scope
}

fn ceil_micro(tokens: u64, per_million: u64) -> u64 {
    if tokens == 0 || per_million == 0 {
        return 0;
    }
    tokens.saturating_mul(per_million).div_ceil(1_000_000)
}

fn stream_meter(
    published: &Published,
    family: ProtocolFamily,
    lane: &Lane,
    meter: &Meter<'_>,
) -> StreamMeter {
    let parser: Box<dyn UsageParser> = match family {
        ProtocolFamily::Openai => OpenAiAdapter::new(lane.upstream.api_key.clone()).usage_parser(),
        ProtocolFamily::Anthropic => {
            AnthropicAdapter::new(lane.upstream.api_key.clone(), lane.version_default.clone())
                .usage_parser()
        }
    };
    StreamMeter {
        capability: meter.capability.to_string(),
        estimated: meter.estimated,
        rates: rates_for(published, &lane.upstream.deployment_id, meter.capability),
        cache_in_input: matches!(family, ProtocolFamily::Openai),
        parser,
    }
}

struct Meter<'a> {
    authed: Option<&'a AuthenticatedKey>,
    model: &'a str,
    capability: ih_core::Capability,
    estimated: Usage,
    project_id: Uuid,
}

#[allow(clippy::too_many_arguments)]
fn note_usage(
    state: &State,
    published: &Published,
    deployment_id: &str,
    family: ProtocolFamily,
    meter: &Meter<'_>,
    request_id: Uuid,
    status: u16,
    body: &[u8],
    latency: Duration,
    meta: Option<RequestMeta>,
) {
    let Some(key) = meter.authed else {
        return;
    };
    let project_id = meter.project_id;
    let team_id = project_team(published, project_id);
    let usage = crate::usage::settle_usage(meter.estimated, body);
    let cost_micro_usd = rates_for(published, deployment_id, meter.capability).and_then(|rates| {
        ih_core::charge_micro_usd(&usage, &rates, matches!(family, ProtocolFamily::Openai))
    });
    if usage.source == UsageSource::Estimated {
        state.metrics.add_usage_estimated();
    }
    let meta = meta.map(|mut meta| {
        meta.latency_ms = Some(latency.as_millis() as i32);
        meta
    });
    state.usage.try_record(
        ih_core::UsageRecord {
            request_id,
            created_at_unix: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or(Duration::ZERO)
                .as_secs() as i64,
            org_id: key.org_id,
            team_id,
            project_id,
            key_id_b64: key.key_id.clone(),
            public_model: meter.model.to_string(),
            capability: meter.capability.to_string(),
            status: if status < 400 { "ok" } else { "error" }.into(),
            http_status: status,
            usage,
            cost_micro_usd,
            latency_ms: latency.as_millis() as u64,
            stream: false,
            cache_in_input: Some(matches!(family, ProtocolFamily::Openai)),
        },
        meta,
    );
}

pub(crate) fn admit(
    state: &State,
    published: Option<&Published>,
    headers: &HeaderMap,
    shape: ErrorShape,
) -> Result<Option<AuthenticatedKey>, ErrorBody> {
    if let Some(published) = published {
        if published.keys.enforces() {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or(Duration::ZERO)
                .as_secs() as i64;
            return match presented_secret(headers)
                .and_then(|token| published.keys.authenticate(&token, now))
            {
                Some(key) => Ok(Some(key)),
                None => Err(shaped_error(shape, RouteError::InvalidApiKey)),
            };
        }
    }
    if let Some(key) = &state.gateway_key {
        return match presented_secret(headers) {
            Some(secret) if key.matches(&secret) => Ok(None),
            _ => Err(shaped_error(shape, RouteError::InvalidApiKey)),
        };
    }
    Ok(None)
}

/// The project's allowlist against the address the request came from. A
/// request with no key has no project and is not checked.
pub(crate) fn open_project_ids(
    state: &State,
    published: &Published,
    key: &AuthenticatedKey,
    peer: Option<IpAddr>,
    forwarded_for: Option<&str>,
) -> Vec<Uuid> {
    let client =
        peer.and_then(|peer| ih_core::client_address(peer, forwarded_for, &state.trusted_proxies));
    key.project_ids
        .iter()
        .copied()
        .filter(|project_id| {
            published
                .allowlists
                .get(project_id)
                .is_none_or(|allowlist| allowlist.permits(client))
        })
        .collect()
}

pub(crate) fn project_team(published: &Published, project_id: Uuid) -> Uuid {
    published
        .snapshot
        .projects
        .iter()
        .find(|project| project.id == project_id)
        .map(|project| project.team_id)
        .expect("route project is missing from the snapshot")
}

pub(crate) fn allowlist_error(
    state: &State,
    published: &Published,
    key: &AuthenticatedKey,
    peer: Option<IpAddr>,
    forwarded_for: Option<&str>,
    shape: ErrorShape,
) -> Option<ErrorBody> {
    open_project_ids(state, published, key, peer, forwarded_for)
        .is_empty()
        .then(|| shaped_error(shape, RouteError::Forbidden))
}

fn replace_header(headers: &[(String, String)], name: &str, value: &str) -> Vec<(String, String)> {
    let mut out = headers
        .iter()
        .filter(|(header, _)| !header.eq_ignore_ascii_case(name))
        .cloned()
        .collect::<Vec<_>>();
    out.push((name.to_string(), value.to_string()));
    out
}

fn chat_as_sse(completion: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(completion.len() + 32);
    out.extend_from_slice(b"data: ");
    out.extend_from_slice(completion);
    out.extend_from_slice(b"\n\ndata: [DONE]\n\n");
    out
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

fn remember(state: &State, published: &Published) {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_secs() as i64;
    let age = now.saturating_sub(published.snapshot.compiled_at.timestamp());
    state
        .metrics
        .set_snapshot(published.snapshot.revision, Duration::from_secs(age as u64));
}

#[allow(clippy::too_many_arguments)]
fn fail(
    ctx: &mut Ctx,
    state: &State,
    request_id: &str,
    deployment_id: Option<&str>,
    route: &'static str,
    started: Instant,
    err: ErrorBody,
    inflight: Option<Inflight>,
) -> Response<RespBody> {
    state
        .metrics
        .observe_duration(route, err.status, started.elapsed());
    if let Some(mut meta) = ctx.meta.clone() {
        meta.status = "error".into();
        meta.http_status = Some(i32::from(err.status));
        meta.latency_ms = Some(started.elapsed().as_millis() as i32);
        meta.error_code = error_code(&err);
        state.usage.try_meta(meta);
    }
    ctx.note_status(err.status);
    access_log(
        request_id,
        &ctx.ids,
        deployment_id,
        err.status,
        started.elapsed(),
    );
    drop(inflight);
    error_response(&err, request_id)
}

pub(crate) enum ReadFail {
    TooLarge,
    Io,
}

pub(crate) async fn read_body(body: Incoming, limit: usize) -> Result<Bytes, ReadFail> {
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

/// Read and discard a refused request's body. A connection closed with bytes
/// still unread is reset, and the client may lose the response it was sent.
/// Bounded by bytes and by time, so a client that stalls its body cannot hold
/// the answer back.
pub(crate) async fn drain(body: Incoming, limit: usize) {
    let _ = tokio::time::timeout(DRAIN_TIMEOUT, discard(body, limit)).await;
}

async fn discard(mut body: Incoming, limit: usize) {
    let mut seen = 0usize;
    while let Some(Ok(frame)) = body.frame().await {
        seen = seen.saturating_add(frame.data_ref().map_or(0, |data| data.len()));
        if seen > limit {
            return;
        }
    }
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
    Uuid::now_v7().to_string()
}

pub(crate) fn encoding_rejected(headers: &HeaderMap) -> bool {
    headers
        .get("content-encoding")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| !value.trim().eq_ignore_ascii_case("identity"))
}

pub(crate) fn content_length_too_big(headers: &HeaderMap, limit: usize) -> bool {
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
