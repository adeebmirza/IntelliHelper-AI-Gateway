//! `GET /v1/models` and `GET /v1/models/{id}` from the snapshot.
//! `anthropic-version` selects the document shape. The list is the models
//! the key may call.

use crate::body::{access_log, LogIds, RespBody};
use crate::config::snapshot_is_known;
use crate::config::State;
use crate::router::error_response;
use crate::routes::chat::{admit, request_id};
use bytes::Bytes;
use chrono::SecondsFormat;
use hyper::body::Incoming;
use hyper::{Request, Response, StatusCode};
use ih_core::{
    all_models, render_anthropic_list, render_anthropic_model, render_openai_list,
    render_openai_model, route_error, visible_models, ProtocolFamily, RouteError,
};
use std::sync::Arc;
use std::time::Instant;

const ROUTE: &str = "/v1/models";

pub async fn serve(
    request: Request<Incoming>,
    state: Arc<State>,
    anthropic_shape: bool,
) -> Response<RespBody> {
    let started = Instant::now();
    let family = if anthropic_shape {
        ProtocolFamily::Anthropic
    } else {
        ProtocolFamily::Openai
    };
    let path = request.uri().path().to_string();
    let (parts, _) = request.into_parts();
    let request_id = request_id(&parts.headers);
    let published = state.published();
    let deployment = published
        .as_ref()
        .and_then(|item| item.lanes.keys().min().map(|id| id.to_string()));
    let mut ids = LogIds::default();
    let authed = match admit(&state, published.as_deref(), &parts.headers, family) {
        Ok(key) => key,
        Err(err) => {
            return finish(
                &state,
                &ids,
                &request_id,
                deployment.as_deref(),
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
        };
    }
    let Some(published) = published else {
        let err = route_error(family, RouteError::GatewayNotReady);
        return finish(
            &state,
            &ids,
            &request_id,
            deployment.as_deref(),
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
            started,
            err.status,
            err,
        );
    }
    let models = match &authed {
        Some(key) => visible_models(&snapshot.routes, key.project_id, key.allowlist.as_deref()),
        None => all_models(&snapshot.routes),
    };
    let created = snapshot.compiled_at.timestamp();
    let created_at = snapshot
        .compiled_at
        .to_rfc3339_opts(SecondsFormat::Secs, true);
    let body = match model_target(&path) {
        Target::List => {
            if anthropic_shape {
                render_anthropic_list(&models, &created_at)
            } else {
                render_openai_list(&models, created)
            }
        }
        Target::One(id) => {
            if !models.iter().any(|model| model == &id) {
                let err = route_error(family, RouteError::ModelNotFound);
                return finish(
                    &state,
                    &ids,
                    &request_id,
                    deployment.as_deref(),
                    started,
                    err.status,
                    err,
                );
            }
            if anthropic_shape {
                render_anthropic_model(&id, &created_at)
            } else {
                render_openai_model(&id, created)
            }
        }
        Target::Bad => {
            let err = route_error(family, RouteError::ModelNotFound);
            return finish(
                &state,
                &ids,
                &request_id,
                deployment.as_deref(),
                started,
                err.status,
                err,
            );
        }
    };
    state
        .metrics
        .observe_duration(ROUTE, StatusCode::OK.as_u16(), started.elapsed());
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

enum Target {
    List,
    One(String),
    Bad,
}

fn model_target(path: &str) -> Target {
    if path == "/v1/models" {
        return Target::List;
    }
    let Some(rest) = path.strip_prefix("/v1/models/") else {
        return Target::Bad;
    };
    if rest.is_empty() || rest.contains('/') {
        return Target::Bad;
    }
    match percent_decode(rest) {
        Some(id) if !id.is_empty() => Target::One(id),
        _ => Target::Bad,
    }
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return None;
            }
            let high = from_hex(bytes[index + 1])?;
            let low = from_hex(bytes[index + 2])?;
            out.push((high << 4) | low);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn from_hex(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn finish(
    state: &State,
    ids: &LogIds,
    request_id: &str,
    deployment_id: Option<&str>,
    started: Instant,
    status: u16,
    err: ih_core::ErrorBody,
) -> Response<RespBody> {
    state
        .metrics
        .observe_duration(ROUTE, status, started.elapsed());
    access_log(request_id, ids, deployment_id, status, started.elapsed());
    error_response(&err, request_id)
}
