//! `POST /v1/search` and `POST /v1/search/{tool}`.
//! The body is the unified search document. The tool name selects a route
//! whose capability is `search.query`.

use crate::body::{access_log, DeploymentPermit, Inflight, LogIds, RespBody};
use crate::config::{snapshot_is_known, Lane, Published, State};
use crate::pool::{release_complete, request_head, BodyMode, Buffered};
use crate::router::error_response;
use crate::routes::chat::{
    admit, budget_charge, content_length_too_big, drain, encoding_rejected, now_unix,
    open_project_ids, project_team, read_body, request_id, rng_seed, xorshift, ReadFail,
};
use bytes::Bytes;
use hyper::body::Incoming;
use hyper::{Request, Response, StatusCode};
use ih_core::{
    build_search, choose, find_route, find_route_in_projects, normalize_search_response,
    parse_search_body, route_error, AuthenticatedKey, BreakerState, Charge, CompiledRoute, Deny,
    DeploymentFamily, ErrorBody, ErrorShape, Pick, ProtocolFamily, RequestMeta, RouteError,
    SearchBuildError, TargetGate, Usage, UsageRecord, DEPLOYMENT_INFLIGHT, MAX_INFLIGHT,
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
    let billing = Uuid::now_v7();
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
            drain(body, BODY_MAX).await;
            return fail(
                &state,
                &request_id,
                started,
                route_error(family, RouteError::Forbidden),
            );
        }
        open
    } else {
        Vec::new()
    };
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
            &open_projects,
            key.allowlist.as_deref(),
            &tool,
        ) {
            ih_core::ModelAccess::Allowed => None,
            ih_core::ModelAccess::NotAllowed => Some(RouteError::ModelNotAllowed),
            ih_core::ModelAccess::NoRoute => Some(RouteError::ModelNotFound),
        };
        if let Some(kind) = kind {
            return fail_model(
                &state,
                &request_id,
                started,
                route_error(family, kind),
                &tool,
            );
        }
    }
    let Some(route) = (if authed.is_some() {
        find_route_in_projects(
            &published.routes,
            &open_projects,
            &tool,
            ih_core::Capability::SearchQuery,
            DeploymentFamily::Search,
        )
    } else {
        find_route(
            &published.routes,
            None,
            &tool,
            ih_core::Capability::SearchQuery,
            DeploymentFamily::Search,
        )
    }) else {
        return fail_model(
            &state,
            &request_id,
            started,
            route_error(family, RouteError::ModelNotFound),
            &tool,
        );
    };
    let ids = authed.as_ref().map(|key| LogIds {
        org_id: Some(key.org_id.to_string()),
        project_id: Some(route.project_id.to_string()),
        key_id: Some(key.key_id.clone()),
        model: Some(tool.clone()),
    });
    let mut rng = rng_seed();
    let first_roll = xorshift(&mut rng);
    if let Some(key) = &authed {
        let (budget, missing) = budget_charge(&published, key, route, bytes.len() as u64, 0);
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or(Duration::ZERO)
            .as_secs() as i64;
        let charge = Charge {
            org_id: key.org_id.to_string(),
            team_id: project_team(&published, route.project_id).to_string(),
            project_id: route.project_id.to_string(),
            key_id: key.key_id.clone(),
            rpm: 1,
            tpm: 0,
            budget_micro_usd: budget,
            price_missing: missing,
            now_unix: now,
        };
        match published.limits.admit(&charge) {
            Ok(hold) => inflight.set_hold(hold),
            Err(Deny::Budget) => {
                return fail(
                    &state,
                    &request_id,
                    started,
                    ih_core::rate_limited(family, true, 60),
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
    let max_attempts = route.max_attempts.max(1);
    let deadline = Instant::now() + route.total;
    let mut failed: Vec<Uuid> = Vec::new();
    let mut skip_cap: Vec<Uuid> = Vec::new();
    let mut skip_probe: Vec<Uuid> = Vec::new();
    let mut reuse_roll = Some(first_roll);
    let mut attempts = 0u8;
    let mut reused = false;
    let mut last_connect = false;
    let mut saved_429: Option<(u16, Bytes, String)> = None;
    loop {
        if attempts >= max_attempts
            || (attempts > 0
                && deadline.saturating_duration_since(Instant::now()) < Duration::from_secs(1))
        {
            if let Some((status, body, deployment)) = saved_429 {
                return finish_upstream(
                    &state,
                    &request_id,
                    started,
                    SearchOutcome {
                        authed: authed.as_ref(),
                        billing,
                        tool: &tool,
                        ids: &ids,
                        deployment_id: &deployment,
                        project_id: route.project_id,
                        team_id: project_team(&published, route.project_id),
                    },
                    status,
                    body,
                );
            }
            let kind = if last_connect {
                RouteError::UpstreamConnect
            } else {
                RouteError::UpstreamTimeout
            };
            return fail_admitted(
                &state,
                &request_id,
                started,
                route_error(family, kind),
                authed.as_ref(),
                billing,
                &tool,
            );
        }
        let gates = search_gates(&published, route, &failed, &skip_cap, &skip_probe);
        let roll = reuse_roll.take().unwrap_or_else(|| xorshift(&mut rng));
        let pick = choose(route.strategy, &route.targets, &gates, None, roll);
        let (index, force) = match pick {
            Pick::Use(index) => (index, false),
            Pick::Force(index) => (index, true),
            Pick::None if !failed.is_empty() && attempts < max_attempts && !reused => {
                failed.clear();
                reused = true;
                continue;
            }
            Pick::None => {
                if let Some((status, body, deployment)) = saved_429 {
                    return finish_upstream(
                        &state,
                        &request_id,
                        started,
                        SearchOutcome {
                            authed: authed.as_ref(),
                            billing,
                            tool: &tool,
                            ids: &ids,
                            deployment_id: &deployment,
                            project_id: route.project_id,
                            team_id: project_team(&published, route.project_id),
                        },
                        status,
                        body,
                    );
                }
                let kind = if attempts == 0 {
                    RouteError::Overloaded
                } else if last_connect {
                    RouteError::UpstreamConnect
                } else {
                    RouteError::UpstreamTimeout
                };
                return fail_admitted(
                    &state,
                    &request_id,
                    started,
                    route_error(family, kind),
                    authed.as_ref(),
                    billing,
                    &tool,
                );
            }
        };
        let target = &route.targets[index];
        let Some(lane) = published.lanes.get(&target.deployment_id).cloned() else {
            return fail_admitted(
                &state,
                &request_id,
                started,
                route_error(family, RouteError::UpstreamConnect),
                authed.as_ref(),
                billing,
                &tool,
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
            return fail_admitted(
                &state,
                &request_id,
                started,
                route_error(family, RouteError::UpstreamConnect),
                authed.as_ref(),
                billing,
                &tool,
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
                return fail_admitted(
                    &state,
                    &request_id,
                    started,
                    route_error(family, RouteError::NotImplemented),
                    authed.as_ref(),
                    billing,
                    &tool,
                );
            }
            Err(_) => {
                return fail_admitted(
                    &state,
                    &request_id,
                    started,
                    route_error(family, RouteError::WrongType("search")),
                    authed.as_ref(),
                    billing,
                    &tool,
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
        attempts = attempts.saturating_add(1);
        let upstream = lane
            .pool
            .send(&head, &call.body, started, route.per_try, deadline)
            .await;
        let upstream = match upstream {
            Ok(upstream) => upstream,
            Err(_) => {
                settle_breaker(&lane, false);
                if let Some(guard) = guard.as_mut() {
                    guard.settle();
                }
                drop(permit);
                failed.push(lane.id);
                last_connect = true;
                continue;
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
                settle_breaker(&lane, false);
                if let Some(guard) = guard.as_mut() {
                    guard.settle();
                }
                return fail_admitted(
                    &state,
                    &request_id,
                    started,
                    route_error(family, RouteError::RequestTooLarge),
                    authed.as_ref(),
                    billing,
                    &tool,
                );
            }
            Err(_) => {
                settle_breaker(&lane, false);
                if let Some(guard) = guard.as_mut() {
                    guard.settle();
                }
                drop(permit);
                failed.push(lane.id);
                last_connect = false;
                continue;
            }
        };
        if let Some(socket) = conn.take() {
            let reusable =
                upstream.reusable && matches!(mode, BodyMode::Length(0) | BodyMode::Close);
            release_complete(&lane.pool, socket, reusable && upstream.status < 500);
        }
        let class = ih_core::classify_status(upstream.status);
        settle_breaker(&lane, upstream.status < 500);
        if let Some(guard) = guard.as_mut() {
            guard.settle();
        }
        drop(permit);
        let another = route.targets.iter().any(|candidate| {
            candidate.deployment_id != lane.id && !failed.contains(&candidate.deployment_id)
        });
        let remaining = deadline.saturating_duration_since(Instant::now());
        if ih_core::start_another(attempts, max_attempts, remaining, class, false, another) {
            if class == ih_core::AttemptClass::Fallback429 {
                saved_429 = Some((upstream.status, raw, lane.id.to_string()));
            }
            failed.push(lane.id);
            last_connect = false;
            continue;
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
        return finish_upstream(
            &state,
            &request_id,
            started,
            SearchOutcome {
                authed: authed.as_ref(),
                billing,
                tool: &tool,
                ids: &ids,
                deployment_id: &lane.id.to_string(),
                project_id: route.project_id,
                team_id: project_team(&published, route.project_id),
            },
            status.as_u16(),
            response_body,
        );
    }
}

struct SearchOutcome<'a> {
    authed: Option<&'a AuthenticatedKey>,
    billing: Uuid,
    tool: &'a str,
    ids: &'a Option<LogIds>,
    deployment_id: &'a str,
    project_id: Uuid,
    team_id: Uuid,
}

fn finish_upstream(
    state: &State,
    request_id: &str,
    started: Instant,
    outcome: SearchOutcome<'_>,
    status: u16,
    body: Bytes,
) -> Response<RespBody> {
    if let Some(key) = outcome.authed {
        record_search(
            state,
            SearchBill {
                key,
                billing: outcome.billing,
                tool: outcome.tool,
                status,
                started,
                bill_usage: status != 429,
                project_id: outcome.project_id,
                team_id: outcome.team_id,
            },
        );
    }
    let logged = outcome.ids.clone().unwrap_or_default();
    state
        .metrics
        .observe_duration(ROUTE, status, started.elapsed());
    access_log(
        request_id,
        &logged,
        Some(outcome.deployment_id),
        status,
        started.elapsed(),
    );
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .header("x-request-id", request_id)
        .body(RespBody::full(body))
        .expect("search response")
}

fn fail_admitted(
    state: &State,
    request_id: &str,
    started: Instant,
    err: ErrorBody,
    authed: Option<&AuthenticatedKey>,
    billing: Uuid,
    tool: &str,
) -> Response<RespBody> {
    if let Some(key) = authed {
        record_search(
            state,
            SearchBill {
                key,
                billing,
                tool,
                status: err.status,
                started,
                bill_usage: err.status != 429,
                project_id: key.project_id,
                team_id: key.team_id,
            },
        );
    }
    fail_model(state, request_id, started, err, tool)
}

fn search_gates(
    published: &Published,
    route: &CompiledRoute,
    blocked: &[Uuid],
    skip_cap: &[Uuid],
    skip_probe: &[Uuid],
) -> Vec<TargetGate> {
    let now = Instant::now();
    route
        .targets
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

fn settle_breaker(lane: &Lane, ok: bool) {
    let mut breaker = lane.breaker.lock().unwrap_or_else(|err| err.into_inner());
    let now = Instant::now();
    if ok {
        breaker.succeed(now);
    } else {
        breaker.fail(now);
    }
}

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

struct SearchBill<'a> {
    key: &'a AuthenticatedKey,
    billing: Uuid,
    tool: &'a str,
    status: u16,
    started: Instant,
    bill_usage: bool,
    project_id: Uuid,
    team_id: Uuid,
}

fn record_search(state: &State, bill: SearchBill<'_>) {
    let SearchBill {
        key,
        billing,
        tool,
        status,
        started,
        bill_usage,
        project_id,
        team_id,
    } = bill;
    let meta = RequestMeta {
        request_id: billing,
        created_at_unix: now_unix(),
        org_id: key.org_id,
        team_id,
        project_id,
        key_id_b64: key.key_id.clone(),
        protocol: "openai".into(),
        route: ROUTE.into(),
        public_model: Some(tool.to_string()),
        status: if status < 400 { "ok" } else { "error" }.into(),
        http_status: Some(i32::from(status)),
        latency_ms: Some(started.elapsed().as_millis() as i32),
        ttfb_ms: None,
        stream: false,
        error_code: (status >= 400).then(|| format!("upstream_{status}")),
        body_object_key: None,
    };
    if !bill_usage {
        state.usage.try_meta(meta);
        return;
    }
    state.usage.try_record(
        UsageRecord {
            request_id: billing,
            created_at_unix: meta.created_at_unix,
            org_id: key.org_id,
            team_id,
            project_id,
            key_id_b64: key.key_id.clone(),
            public_model: tool.to_string(),
            capability: "search.query".into(),
            status: meta.status.clone(),
            http_status: status,
            usage: Usage {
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
            cache_in_input: None,
        },
        Some(meta),
    );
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
    fail_model(state, request_id, started, err, "")
}

fn fail_model(
    state: &State,
    request_id: &str,
    started: Instant,
    err: ErrorBody,
    model: &str,
) -> Response<RespBody> {
    let ids = LogIds {
        model: (!model.is_empty()).then(|| model.to_string()),
        ..LogIds::default()
    };
    state
        .metrics
        .observe_duration(ROUTE, err.status, started.elapsed());
    access_log(request_id, &ids, None, err.status, started.elapsed());
    error_response(&err, request_id)
}
