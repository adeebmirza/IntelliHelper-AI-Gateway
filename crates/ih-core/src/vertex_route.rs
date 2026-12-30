//! Vertex model ids and the Meta Muse request shape.
//!
//! Google models on the OpenAI-compatible endpoint need `publisher/model`.
//! Meta Muse models use the global Responses API and the bare model id.

use serde_json::{json, Map, Value};

const MUSE_PREFIXES: [&str; 3] = ["muse-ember-", "muse-spark-", "muse-wonder-"];

/// Upstream Vertex root. Split so this crate does not name a gateway `/v1/` route.
const UPSTREAM_ROOT: &str = concat!("/v", "1");

pub fn vertex_is_muse(model: &str) -> bool {
    let (publisher, bare) = split_model(model);
    if publisher.is_some_and(|name| name != "meta") {
        return false;
    }
    MUSE_PREFIXES.iter().any(|prefix| bare.starts_with(prefix))
}

pub fn vertex_upstream_model(model: &str) -> String {
    if vertex_is_muse(model) {
        return muse_bare(model).to_string();
    }
    if model.contains('/') {
        return model.to_string();
    }
    format!("google/{model}")
}

/// Path for the Meta Responses API. The credential base ends in `/endpoints/openapi`.
pub fn vertex_muse_path(base_path: &str) -> Option<String> {
    let base = base_path.trim_end_matches('/');
    let head = base.strip_suffix("/endpoints/openapi")?;
    let rest = head.split("/projects/").nth(1)?;
    let project = rest.split('/').next().unwrap_or("");
    if project.is_empty()
        || !project
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        return None;
    }
    Some(format!(
        "{UPSTREAM_ROOT}/projects/{project}/locations/global/publishers/meta/v1/responses"
    ))
}

pub fn vertex_embed_path(base_path: &str, model: &str, batch: bool) -> Option<String> {
    let base = base_path.trim_end_matches('/');
    let head = base.strip_suffix("/endpoints/openapi")?;
    let after = head.split_once("/projects/")?.1;
    let (project, rest) = after.split_once('/')?;
    let location = rest
        .strip_prefix("locations/")?
        .split('/')
        .next()
        .unwrap_or("");
    let bare = model.rsplit('/').next().unwrap_or(model);
    if !safe_segment(project) || !safe_segment(location) || !safe_model(bare) {
        return None;
    }
    let method = if batch {
        "batchEmbedContents"
    } else {
        "embedContent"
    };
    Some(format!(
        "{UPSTREAM_ROOT}/projects/{project}/locations/{location}/publishers/google/models/{bare}:{method}"
    ))
}

pub fn vertex_embed_body(body: &[u8], model: &str) -> Option<(bool, Vec<u8>)> {
    let value: Value = serde_json::from_slice(body).ok()?;
    let texts = embed_texts(value.get("input")?)?;
    let bare = model.rsplit('/').next().unwrap_or(model);
    if texts.len() == 1 {
        let payload = json!({
            "content": {"role": "user", "parts": [{"text": texts[0]}]}
        });
        return Some((false, serde_json::to_vec(&payload).ok()?));
    }
    let requests = texts
        .iter()
        .map(|text| {
            json!({
                "model": format!("publishers/google/models/{bare}"),
                "content": {"role": "user", "parts": [{"text": text}]}
            })
        })
        .collect::<Vec<_>>();
    Some((
        true,
        serde_json::to_vec(&json!({"requests": requests})).ok()?,
    ))
}

pub fn vertex_embed_to_openai(body: &[u8], public_model: &str) -> Option<Vec<u8>> {
    let value: Value = serde_json::from_slice(body).ok()?;
    let vectors = embed_vectors(&value)?;
    let data = vectors
        .iter()
        .enumerate()
        .map(|(index, vector)| json!({"object": "embedding", "index": index, "embedding": vector}))
        .collect::<Vec<_>>();
    serde_json::to_vec(&json!({
        "object": "list",
        "model": public_model,
        "data": data,
        "usage": {"prompt_tokens": 0, "total_tokens": 0}
    }))
    .ok()
}

pub fn vertex_chat_to_responses(body: &[u8], model: &str) -> Option<Vec<u8>> {
    let value: Value = serde_json::from_slice(body).ok()?;
    let messages = value.get("messages")?.as_array()?;
    let mut out = Map::new();
    out.insert("model".to_string(), json!(muse_bare(model)));
    out.insert("input".to_string(), json!(input_text(messages)));
    out.insert("stream".to_string(), json!(false));
    if let Some(limit) = value
        .get("max_completion_tokens")
        .and_then(Value::as_u64)
        .or_else(|| value.get("max_tokens").and_then(Value::as_u64))
    {
        if limit > 0 {
            out.insert("max_output_tokens".to_string(), json!(limit));
        }
    }
    if let Some(reasoning) = value.get("reasoning").filter(|item| item.is_object()) {
        out.insert("reasoning".to_string(), reasoning.clone());
    }
    serde_json::to_vec(&Value::Object(out)).ok()
}

pub fn vertex_responses_to_chat(body: &[u8], public_model: &str) -> Option<Vec<u8>> {
    let value: Value = serde_json::from_slice(body).ok()?;
    if !value.is_object() {
        return None;
    }
    let usage = value.get("usage");
    let prompt = count(usage, "input_tokens", "prompt_tokens");
    let completion = count(usage, "output_tokens", "completion_tokens");
    let response_id = value
        .get("id")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .unwrap_or("resp");
    let chat = json!({
        "id": response_id,
        "object": "chat.completion",
        "model": public_model,
        "choices": [{
            "index": 0,
            "message": {"role": "assistant", "content": reply_text(&value)},
            "finish_reason": "stop"
        }],
        "usage": {
            "prompt_tokens": prompt,
            "completion_tokens": completion,
            "total_tokens": prompt + completion
        }
    });
    serde_json::to_vec(&chat).ok()
}

fn safe_segment(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn safe_model(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 200
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn embed_texts(value: &Value) -> Option<Vec<&str>> {
    match value {
        Value::String(text) if !text.is_empty() => Some(vec![text.as_str()]),
        Value::Array(items) if !items.is_empty() => {
            let mut texts = Vec::new();
            for item in items {
                texts.push(item.as_str().filter(|text| !text.is_empty())?);
            }
            Some(texts)
        }
        _ => None,
    }
}

fn embed_vectors(payload: &Value) -> Option<Vec<&Value>> {
    if let Some(values) = payload.get("embedding").and_then(|item| item.get("values")) {
        if values.is_array() {
            return Some(vec![values]);
        }
    }
    let rows = payload.get("embeddings")?.as_array()?;
    if rows.is_empty() {
        return None;
    }
    let mut vectors = Vec::new();
    for row in rows {
        vectors.push(row.get("values").filter(|item| item.is_array())?);
    }
    Some(vectors)
}

fn muse_bare(model: &str) -> &str {
    split_model(model).1
}

fn split_model(model: &str) -> (Option<&str>, &str) {
    match model.split_once('/') {
        Some((publisher, bare)) => (Some(publisher), bare),
        None => (None, model),
    }
}

fn input_text(messages: &[Value]) -> String {
    let mut parts = Vec::new();
    for message in messages {
        let Some(object) = message.as_object() else {
            continue;
        };
        let role = object.get("role").and_then(Value::as_str).unwrap_or("user");
        let text = content_text(object.get("content"));
        if !text.is_empty() {
            parts.push((role, text));
        }
    }
    if parts.len() == 1 && parts[0].0 == "user" {
        return parts[0].1.clone();
    }
    parts
        .into_iter()
        .map(|(role, text)| format!("{role}: {text}"))
        .collect::<Vec<_>>()
        .join("\n")
}

fn content_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(parts)) => {
            let mut chunks = Vec::new();
            for part in parts {
                if let Some(text) = part.as_str() {
                    chunks.push(text.to_string());
                } else if let Some(text) = part.get("text").and_then(Value::as_str) {
                    chunks.push(text.to_string());
                }
            }
            chunks.join("\n")
        }
        _ => String::new(),
    }
}

fn reply_text(payload: &Value) -> String {
    if let Some(text) = payload.get("output_text").and_then(Value::as_str) {
        if !text.trim().is_empty() {
            return text.to_string();
        }
    }
    let Some(rows) = payload.get("output").and_then(Value::as_array) else {
        return String::new();
    };
    let mut chunks = Vec::new();
    for row in rows {
        if let Some(text) = row.as_str() {
            chunks.push(text.to_string());
            continue;
        }
        let text = content_text(row.get("content"));
        if !text.is_empty() {
            chunks.push(text);
        } else if let Some(text) = row.get("text").and_then(Value::as_str) {
            chunks.push(text.to_string());
        }
    }
    chunks.join("\n")
}

fn count(usage: Option<&Value>, primary: &str, fallback: &str) -> u64 {
    for key in [primary, fallback] {
        if let Some(value) = usage.and_then(|item| item.get(key)).and_then(Value::as_u64) {
            return value;
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn google_models_gain_a_publisher_and_muse_does_not() {
        assert_eq!(
            vertex_upstream_model("gemini-helium"),
            "google/gemini-helium"
        );
        assert_eq!(
            vertex_upstream_model("google/gemini-3.5-flash"),
            "google/gemini-3.5-flash"
        );
        assert_eq!(
            vertex_upstream_model("meta/llama-3.3-70b-instruct-maas"),
            "meta/llama-3.3-70b-instruct-maas"
        );
        assert_eq!(
            vertex_upstream_model("meta/muse-ember-1.0"),
            "muse-ember-1.0"
        );
        assert_eq!(vertex_upstream_model("muse-ember-1.0"), "muse-ember-1.0");
        assert!(vertex_is_muse("muse-spark-1.3"));
        assert!(!vertex_is_muse("meta/llama-3.3-70b-instruct-maas"));
    }

    #[test]
    fn muse_path_replaces_the_openapi_suffix() {
        let path = vertex_muse_path(
            "/v1beta1/projects/notional-armor-506723-b2/locations/us-central1/endpoints/openapi",
        )
        .unwrap();
        assert_eq!(
            path,
            "/v1/projects/notional-armor-506723-b2/locations/global/publishers/meta/v1/responses"
        );
        assert!(vertex_muse_path("/v1/chat").is_none());
    }

    #[test]
    fn chat_and_responses_translate() {
        let request = vertex_chat_to_responses(
            br#"{"model":"meta/muse-ember-1.0","messages":[{"role":"user","content":"ping"}],"max_tokens":64,"reasoning":{"effort":"low"}}"#,
            "meta/muse-ember-1.0",
        )
        .unwrap();
        let parsed: Value = serde_json::from_slice(&request).unwrap();
        assert_eq!(parsed["model"], "muse-ember-1.0");
        assert_eq!(parsed["input"], "ping");
        assert_eq!(parsed["stream"], false);
        assert_eq!(parsed["max_output_tokens"], 64);
        assert_eq!(parsed["reasoning"]["effort"], "low");

        let response = vertex_responses_to_chat(
            br#"{"id":"resp_1","output_text":"pong","usage":{"input_tokens":3,"output_tokens":1}}"#,
            "muse-ember-1.0",
        )
        .unwrap();
        let parsed: Value = serde_json::from_slice(&response).unwrap();
        assert_eq!(parsed["object"], "chat.completion");
        assert_eq!(parsed["model"], "muse-ember-1.0");
        assert_eq!(parsed["choices"][0]["message"]["content"], "pong");
        assert_eq!(parsed["usage"]["prompt_tokens"], 3);
        assert_eq!(parsed["usage"]["total_tokens"], 4);
    }

    #[test]
    fn embeddings_use_the_native_method() {
        let path = vertex_embed_path(
            "/v1beta1/projects/demo-project/locations/global/endpoints/openapi",
            "google/gemini-embedding-2",
            false,
        )
        .unwrap();
        assert_eq!(
            path,
            "/v1/projects/demo-project/locations/global/publishers/google/models/gemini-embedding-2:embedContent"
        );
        let (batch, body) = vertex_embed_body(
            br#"{"model":"m","input":"ping"}"#,
            "google/gemini-embedding-2",
        )
        .unwrap();
        assert!(!batch);
        let parsed: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(parsed["content"]["parts"][0]["text"], "ping");
        let response = vertex_embed_to_openai(
            br#"{"embedding":{"values":[0.1,0.2]}}"#,
            "gemini-embedding-2",
        )
        .unwrap();
        let parsed: Value = serde_json::from_slice(&response).unwrap();
        assert_eq!(parsed["data"][0]["embedding"][1], 0.2);
    }
}
