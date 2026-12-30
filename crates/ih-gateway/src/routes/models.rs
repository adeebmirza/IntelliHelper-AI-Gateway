//! The catalog list and one model, from the snapshot. The dispatch decides the
//! document shape and which target the path names. The list is the models the
//! key may call.

use crate::body::{access_log, LogIds, RespBody};
use crate::config::snapshot_is_known;
use crate::config::State;
use crate::router::error_response;
use crate::routes::chat::{self, admit, request_id};
use bytes::Bytes;
use chrono::SecondsFormat;
use hyper::body::Incoming;
use hyper::{Request, Response, StatusCode};
use ih_core::{
    all_models, render_anthropic_list, render_anthropic_model, render_openai_list,
    render_openai_model, route_error, visible_models, AuthenticatedKey, ErrorShape, ModelTarget,
    ProtocolFamily, RequestMeta, RouteError,
};
use std::sync::Arc;
use std::time::Instant;

pub async fn serve(
    request: Request<Incoming>,
    state: Arc<State>,
    anthropic_shape: bool,
    route: &'static str,
    target: ModelTarget,
) -> Response<RespBody> {
    let started = Instant::now();
    let family = if anthropic_shape {
        ProtocolFamily::Anthropic
    } else {
        ProtocolFamily::Openai
    };
    let shape = ErrorShape::from(family);
    let (parts, _) = request.into_parts();
    let request_id = request_id(&parts.headers);
    let published = state.published();
    let deployment: Option<String> = None;
    let mut ids = LogIds::default();
    let authed = match admit(&state, published.as_deref(), &parts.headers, shape) {
        Ok(key) => key,
        Err(err) => {
            return finish(
                &state,
                &ids,
                &request_id,
                deployment.as_deref(),
                route,
                started,
                err.status,
                err,
            )
        }
    };
    if let Some(key) = &authed {
        ids = LogIds {
            org_id: Some(key.org_id.to_string()),
            project_id: Some(key.project_id.to_string()),
            key_id: Some(key.key_id.clone()),
            model: None,
        };
    }
    let Some(published) = published else {
        let err = route_error(family, RouteError::GatewayNotReady);
        return finish(
            &state,
            &ids,
            &request_id,
            deployment.as_deref(),
            route,
            started,
            err.status,
            err,
        );
    };
    let snapshot = &published.snapshot;
    if !snapshot_is_known(snapshot) {
        let err = route_error(family, RouteError::GatewayNotReady);
        return finish(
            &state,
            &ids,
            &request_id,
            deployment.as_deref(),
            route,
            started,
            err.status,
            err,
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
        if let Some(err) = chat::allowlist_error(&state, &published, key, peer, forwarded, shape) {
            return finish(
                &state,
                &ids,
                &request_id,
                deployment.as_deref(),
                route,
                started,
                err.status,
                err,
            );
        }
    }
    let models = match &authed {
        Some(key) => {
            let peer = parts
                .extensions
                .get::<crate::server::PeerAddr>()
                .map(|item| item.0.ip());
            let forwarded = parts
                .headers
                .get("x-forwarded-for")
                .and_then(|value| value.to_str().ok());
            let open = chat::open_project_ids(&state, &published, key, peer, forwarded);
            visible_models(&snapshot.routes, &open, key.allowlist.as_deref())
        }
        None => all_models(&snapshot.routes),
    };
    let created = snapshot.compiled_at.timestamp();
    let created_at = snapshot
        .compiled_at
        .to_rfc3339_opts(SecondsFormat::Secs, true);
    let body = match target {
        ModelTarget::List => {
            if anthropic_shape {
                render_anthropic_list(&models, &created_at)
            } else {
                render_openai_list(&models, created)
            }
        }
        ModelTarget::One(ref id) => {
            ids.model = Some(id.clone());
            if !models.iter().any(|model| model == id) {
                let err = route_error(family, RouteError::ModelNotFound);
                remember_model(
                    &state,
                    authed.as_ref(),
                    id,
                    route,
                    err.status,
                    started,
                    anthropic_shape,
                );
                return finish(
                    &state,
                    &ids,
                    &request_id,
                    deployment.as_deref(),
                    route,
                    started,
                    err.status,
                    err,
                );
            }
            if anthropic_shape {
                render_anthropic_model(id, &created_at)
            } else {
                render_openai_model(id, created)
            }
        }
        ModelTarget::Bad => {
            let err = route_error(family, RouteError::ModelNotFound);
            return finish(
                &state,
                &ids,
                &request_id,
                deployment.as_deref(),
                route,
                started,
                err.status,
                err,
            );
        }
    };
    if let ModelTarget::One(id) = &target {
        remember_model(
            &state,
            authed.as_ref(),
            id,
            route,
            StatusCode::OK.as_u16(),
            started,
            anthropic_shape,
        );
    }
    state
        .metrics
        .observe_duration(route, StatusCode::OK.as_u16(), started.elapsed());
    access_log(
        &request_id,
        &ids,
        deployment.as_deref(),
        StatusCode::OK.as_u16(),
        started.elapsed(),
    );
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "application/json")
        .header("x-request-id", request_id)
        .body(RespBody::full(Bytes::from(body)))
        .expect("models")
}

fn remember_model(
    state: &State,
    key: Option<&AuthenticatedKey>,
    model: &str,
    route: &'static str,
    status: u16,
    started: Instant,
    anthropic_shape: bool,
) {
    let Some(key) = key else {
        return;
    };
    state.usage.try_meta(RequestMeta {
        request_id: uuid::Uuid::now_v7(),
        created_at_unix: chat::now_unix(),
        org_id: key.org_id,
        team_id: key.team_id,
        project_id: key.project_id,
        key_id_b64: key.key_id.clone(),
        protocol: if anthropic_shape {
            "anthropic"
        } else {
            "openai"
        }
        .into(),
        route: route.into(),
        public_model: Some(model.to_string()),
        status: if status < 400 { "ok" } else { "error" }.into(),
        http_status: Some(i32::from(status)),
        latency_ms: Some(started.elapsed().as_millis() as i32),
        ttfb_ms: None,
        stream: false,
        error_code: (status >= 400).then(|| format!("upstream_{status}")),
        body_object_key: None,
    });
}

#[allow(clippy::too_many_arguments)]
fn finish(
    state: &State,
    ids: &LogIds,
    request_id: &str,
    deployment_id: Option<&str>,
    route: &'static str,
    started: Instant,
    status: u16,
    err: ih_core::ErrorBody,
) -> Response<RespBody> {
    state
        .metrics
        .observe_duration(route, status, started.elapsed());
    access_log(request_id, ids, deployment_id, status, started.elapsed());
    error_response(&err, request_id)
}
