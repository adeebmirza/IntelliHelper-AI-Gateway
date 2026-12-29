//! Reserved modality paths. The kernel runs in order: authenticate, snapshot,
//! project allowlist, capability authorize, rate limit, then the 501. No
//! adapter `prepare` runs, so no upstream is contacted.

use crate::body::{access_log, LogIds, RespBody};
use crate::config::{snapshot_is_known, Published, State};
use crate::router::error_response;
use crate::routes::chat::{admit, allowlist_error, drain, now_unix, request_id};
use hyper::body::Incoming;
use hyper::http::request::Parts;
use hyper::{Request, Response};
use ih_core::{
    shaped_error, shaped_rate_limited, AuthenticatedKey, Charge, Deny, ErrorBody, RouteError,
    CHAT_BODY_MAX,
};
use ih_modalities_reserved::{authorize, not_implemented, Reserved};
use std::sync::Arc;
use std::time::Instant;

pub async fn serve(
    request: Request<Incoming>,
    state: Arc<State>,
    reserved: Reserved,
) -> Response<RespBody> {
    let started = Instant::now();
    let (parts, body) = request.into_parts();
    let request_id = request_id(&parts.headers);
    let mut ids = LogIds::default();
    let err = kernel(
        &state,
        &parts,
        state.published().as_deref(),
        &reserved,
        &mut ids,
    );
    drain(body, CHAT_BODY_MAX).await;
    finish(&state, &ids, &request_id, started, &reserved, err)
}

/// Authenticate, then the snapshot, the project allowlist, the capability, and
/// the rate limit. Every one of those runs before the 501.
fn kernel(
    state: &State,
    parts: &Parts,
    published: Option<&Published>,
    reserved: &Reserved,
    ids: &mut LogIds,
) -> ErrorBody {
    let authed = match admit(state, published, &parts.headers, reserved.shape) {
        Ok(key) => key,
        Err(err) => return err,
    };
    if let Some(key) = &authed {
        *ids = ids_for(key);
    }

    let Some(published) = published else {
        return shaped_error(reserved.shape, RouteError::GatewayNotReady);
    };
    if !snapshot_is_known(&published.snapshot) {
        return shaped_error(reserved.shape, RouteError::GatewayNotReady);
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
        if let Some(err) = allowlist_error(state, published, key, peer, forwarded, reserved.shape) {
            return err;
        }
    }

    if let Err(err) = authorize(reserved) {
        return err;
    }

    if let Some(key) = &authed {
        let charge = Charge {
            org_id: key.org_id.to_string(),
            team_id: key.team_id.to_string(),
            project_id: key.project_id.to_string(),
            key_id: key.key_id.clone(),
            rpm: 1,
            tpm: 0,
            budget_micro_usd: 0,
            price_missing: false,
            now_unix: now_unix(),
        };
        if let Err(deny) = published.limits.admit(&charge) {
            state.metrics.add_rate_limited();
            let (budget, retry_after) = match deny {
                Deny::Budget => (true, 60),
                Deny::Rate { retry_after } => (false, retry_after),
            };
            return shaped_rate_limited(reserved.shape, budget, retry_after);
        }
    }

    not_implemented(reserved)
}

fn ids_for(key: &AuthenticatedKey) -> LogIds {
    LogIds {
        org_id: Some(key.org_id.to_string()),
        project_id: Some(key.project_id.to_string()),
        key_id: Some(key.key_id.clone()),
        model: None,
    }
}

fn finish(
    state: &State,
    ids: &LogIds,
    request_id: &str,
    started: Instant,
    reserved: &Reserved,
    err: ErrorBody,
) -> Response<RespBody> {
    state
        .metrics
        .observe_duration(reserved.route, err.status, started.elapsed());
    access_log(request_id, ids, None, err.status, started.elapsed());
    error_response(&err, request_id)
}
