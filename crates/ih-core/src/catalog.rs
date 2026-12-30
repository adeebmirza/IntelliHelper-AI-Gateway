//! Model catalog rendered from snapshot routes. This is the list the key may
//! call, not the provider's catalog.

use crate::Route;
use std::collections::HashSet;
use uuid::Uuid;

pub const OWNED_BY: &str = "intellihelper";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ModelAccess {
    Allowed,
    NotAllowed,
    NoRoute,
}

pub fn model_access(
    routes: &[Route],
    project_ids: &[Uuid],
    allowlist: Option<&[String]>,
    model: &str,
) -> ModelAccess {
    let on_project = routes
        .iter()
        .any(|route| project_ids.contains(&route.project_id) && route.public_model == model);
    if !on_project {
        return ModelAccess::NoRoute;
    }
    match allowlist {
        None => ModelAccess::Allowed,
        Some(list) if list.iter().any(|item| item == model) => ModelAccess::Allowed,
        Some(_) => ModelAccess::NotAllowed,
    }
}

pub fn visible_models(
    routes: &[Route],
    project_ids: &[Uuid],
    allowlist: Option<&[String]>,
) -> Vec<String> {
    unique_models(
        routes
            .iter()
            .filter(|route| project_ids.contains(&route.project_id)),
    )
    .into_iter()
    .filter(|model| match allowlist {
        None => true,
        Some(list) => list.iter().any(|item| item == model),
    })
    .collect()
}

pub fn all_models(routes: &[Route]) -> Vec<String> {
    unique_models(routes.iter())
}

fn unique_models<'a>(routes: impl Iterator<Item = &'a Route>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for route in routes {
        if seen.insert(route.public_model.clone()) {
            out.push(route.public_model.clone());
        }
    }
    out
}

pub fn render_openai_list(models: &[String], created: i64) -> Vec<u8> {
    let mut out = String::from("{\"object\":\"list\",\"data\":[");
    for (index, model) in models.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        push_openai_model(&mut out, model, created);
    }
    out.push_str("]}\n");
    out.into_bytes()
}

pub fn render_openai_model(model: &str, created: i64) -> Vec<u8> {
    let mut out = String::new();
    push_openai_model(&mut out, model, created);
    out.push('\n');
    out.into_bytes()
}

fn push_openai_model(out: &mut String, model: &str, created: i64) {
    out.push_str("{\"id\":\"");
    push_escaped(out, model);
    out.push_str("\",\"object\":\"model\",\"created\":");
    out.push_str(&created.to_string());
    out.push_str(",\"owned_by\":\"");
    out.push_str(OWNED_BY);
    out.push_str("\"}");
}

pub fn render_anthropic_list(models: &[String], created_at: &str) -> Vec<u8> {
    let mut out = String::from("{\"data\":[");
    for (index, model) in models.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        push_anthropic_model(&mut out, model, created_at);
    }
    out.push_str("],\"first_id\":");
    match (models.first(), models.last()) {
        (Some(first), Some(last)) => {
            out.push('"');
            push_escaped(&mut out, first);
            out.push_str("\",\"has_more\":false,\"last_id\":\"");
            push_escaped(&mut out, last);
            out.push('"');
        }
        _ => out.push_str("null,\"has_more\":false,\"last_id\":null"),
    }
    out.push_str("}\n");
    out.into_bytes()
}

pub fn render_anthropic_model(model: &str, created_at: &str) -> Vec<u8> {
    let mut out = String::new();
    push_anthropic_model(&mut out, model, created_at);
    out.push('\n');
    out.into_bytes()
}

fn push_anthropic_model(out: &mut String, model: &str, created_at: &str) {
    out.push_str("{\"type\":\"model\",\"id\":\"");
    push_escaped(out, model);
    out.push_str("\",\"display_name\":\"");
    push_escaped(out, model);
    out.push_str("\",\"created_at\":\"");
    push_escaped(out, created_at);
    out.push_str("\",\"capabilities\":{}}");
}

fn push_escaped(out: &mut String, value: &str) {
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            c if c.is_control() => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Capability, RouteStrategy, RouteTarget};
    use std::num::NonZeroU64;

    fn route(model: &str) -> Route {
        Route {
            capability: Capability::TextChat,
            max_attempts: NonZeroU64::new(1).unwrap(),
            per_try_timeout_ms: NonZeroU64::new(1).unwrap(),
            project_id: Uuid::from_u128(3),
            public_model: model.to_string(),
            strategy: RouteStrategy::Priority,
            targets: vec![RouteTarget {
                deployment_id: Uuid::from_u128(5),
                position: 0,
                weight: 1,
            }],
            total_timeout_ms: NonZeroU64::new(1).unwrap(),
        }
    }

    #[test]
    fn allowlist_null_is_the_project_and_a_list_denies_the_rest() {
        let routes = vec![
            route("fixture-model"),
            route("other-model"),
            route("fixture-model"),
        ];
        let project = [Uuid::from_u128(3)];
        assert_eq!(
            model_access(&routes, &project, None, "other-model"),
            ModelAccess::Allowed
        );
        assert_eq!(
            model_access(&routes, &project, Some(&[]), "fixture-model"),
            ModelAccess::NotAllowed
        );
        let allow = vec!["fixture-model".to_string()];
        assert_eq!(
            model_access(&routes, &project, Some(&allow), "other-model"),
            ModelAccess::NotAllowed
        );
        assert_eq!(
            model_access(&routes, &project, Some(&allow), "missing"),
            ModelAccess::NoRoute
        );
        assert_eq!(
            visible_models(&routes, &project, Some(&allow)),
            vec!["fixture-model".to_string()]
        );
    }

    #[test]
    fn shapes_match_the_fixtures() {
        let models = vec!["fixture-model".to_string()];
        let openai = render_openai_list(&models, 1_797_379_200);
        let anthropic = render_anthropic_list(&models, "2026-12-16T00:00:00Z");
        assert_eq!(
            openai,
            include_bytes!("../../../contracts/fixtures/openai/models_list.json")
        );
        assert_eq!(
            anthropic,
            include_bytes!("../../../contracts/fixtures/anthropic/models_list.json")
        );
        let one = render_openai_model("a\"b", 1);
        let text = String::from_utf8(one).unwrap();
        assert!(text.contains(r#""id":"a\"b""#));
        assert!(text.contains(r#""owned_by":"intellihelper""#));
        let claude = String::from_utf8(render_anthropic_model(
            "fixture-model",
            "2026-12-16T00:00:00Z",
        ))
        .unwrap();
        assert!(claude.contains(r#""type":"model""#));
        assert!(claude.contains(r#""display_name":"fixture-model""#));
        assert!(!claude.contains("owned_by"));
    }
}
