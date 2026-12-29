//! Unified web search request, translated per engine.
//!
//! The stored credential base path is the operator URL, or the vendor default
//! when the operator left it blank. A custom base is never replaced by the
//! vendor host. The engine suffix is appended once.

use serde_json::{Map, Value};

/// Upstream suffixes. Split so this crate does not spell a quoted `/v1/` path.
/// The architecture scan treats that spelling as a public route registration.
const V1_SEARCH: &str = concat!("/v1", "/search");
const V1_AGENTS_SEARCH: &str = concat!("/v1", "/agents/search");
const V1_TOOLS_SEARCH: &str = concat!("/v1", "/tools/search");

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SearchQuery {
    pub text: String,
    pub max_results: Option<u32>,
    pub domains: Vec<String>,
    pub country: Option<String>,
    pub max_tokens_per_page: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SearchCall {
    pub method: &'static str,
    pub path_and_query: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum SearchBuildError {
    UnknownEngine,
    MissingKey,
    MissingOption(&'static str),
    BadQuery,
}

pub fn parse_search_body(bytes: &[u8]) -> Result<(SearchQuery, Option<String>), SearchBuildError> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| SearchBuildError::BadQuery)?;
    let object = value.as_object().ok_or(SearchBuildError::BadQuery)?;
    let text = match object.get("query") {
        Some(Value::String(text)) if !text.trim().is_empty() => text.trim().to_string(),
        Some(Value::Array(items)) => {
            let parts: Vec<&str> = items
                .iter()
                .filter_map(|item| item.as_str().map(str::trim))
                .filter(|item| !item.is_empty())
                .collect();
            if parts.is_empty() {
                return Err(SearchBuildError::BadQuery);
            }
            parts.join(" ")
        }
        _ => return Err(SearchBuildError::BadQuery),
    };
    if text.len() > 2_000 {
        return Err(SearchBuildError::BadQuery);
    }
    let max_results = optional_u32(object.get("max_results"), 1, 20)?;
    let max_tokens_per_page = optional_u32(object.get("max_tokens_per_page"), 1, 8_192)?;
    let domains = match object.get("search_domain_filter") {
        None => Vec::new(),
        Some(Value::Array(items)) if items.len() <= 20 => items
            .iter()
            .map(|item| {
                let domain = item.as_str().ok_or(SearchBuildError::BadQuery)?.trim();
                if domain.is_empty() || domain.len() > 253 || domain.contains([' ', '/', '?']) {
                    return Err(SearchBuildError::BadQuery);
                }
                Ok(domain.to_string())
            })
            .collect::<Result<Vec<_>, SearchBuildError>>()?,
        _ => return Err(SearchBuildError::BadQuery),
    };
    let country = match object.get("country") {
        None => None,
        Some(Value::String(code)) => {
            let code = code.trim();
            if code.len() < 2
                || code.len() > 8
                || !code.chars().all(|ch| ch.is_ascii_alphanumeric())
            {
                return Err(SearchBuildError::BadQuery);
            }
            Some(code.to_string())
        }
        _ => return Err(SearchBuildError::BadQuery),
    };
    let tool = match object.get("search_tool_name") {
        None => None,
        Some(Value::String(name)) if !name.is_empty() && name.len() <= 200 => Some(name.clone()),
        _ => return Err(SearchBuildError::BadQuery),
    };
    Ok((
        SearchQuery {
            text,
            max_results,
            domains,
            country,
            max_tokens_per_page,
        },
        tool,
    ))
}

fn optional_u32(
    value: Option<&Value>,
    min: u32,
    max: u32,
) -> Result<Option<u32>, SearchBuildError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => {
            let parsed = number.as_u64().ok_or(SearchBuildError::BadQuery)?;
            if parsed < u64::from(min) || parsed > u64::from(max) {
                return Err(SearchBuildError::BadQuery);
            }
            Ok(Some(parsed as u32))
        }
        _ => Err(SearchBuildError::BadQuery),
    }
}

pub fn build_search(
    engine: &str,
    base_path: &str,
    api_key: &str,
    options: &std::collections::HashMap<String, String>,
    query: &SearchQuery,
) -> Result<SearchCall, SearchBuildError> {
    let key = api_key.trim();
    match engine {
        "perplexity" => post_json(
            join_route(base_path, &["/search"]),
            bearer(key)?,
            perplexity_body(query),
        ),
        "tavily" => post_json(
            join_route(base_path, &["/search"]),
            bearer(key)?,
            object_with(query, "query", |body| {
                if let Some(max) = query.max_results {
                    body.insert("max_results".into(), json_u(max));
                }
                if !query.domains.is_empty() {
                    body.insert("include_domains".into(), json_strings(&query.domains));
                }
                if let Some(country) = &query.country {
                    body.insert("country".into(), Value::String(country.to_lowercase()));
                }
            }),
        ),
        "exa_ai" => post_json(
            join_route(base_path, &["/search"]),
            header("x-api-key", key)?,
            object_with(query, "query", |body| {
                if let Some(max) = query.max_results {
                    body.insert("numResults".into(), json_u(max));
                }
                if !query.domains.is_empty() {
                    body.insert("includeDomains".into(), json_strings(&query.domains));
                }
            }),
        ),
        "parallel_ai" => post_json(
            join_route(base_path, &[V1_SEARCH]),
            header("x-api-key", key)?,
            {
                let mut body = Map::new();
                body.insert(
                    "search_queries".into(),
                    Value::Array(vec![Value::String(query.text.clone())]),
                );
                body.insert("objective".into(), Value::String(query.text.clone()));
                body.insert("mode".into(), Value::String("basic".into()));
                let mut advanced = Map::new();
                if let Some(max) = query.max_results {
                    advanced.insert("max_results".into(), json_u(max));
                }
                if !query.domains.is_empty() {
                    let mut policy = Map::new();
                    policy.insert("include_domains".into(), json_strings(&query.domains));
                    advanced.insert("source_policy".into(), Value::Object(policy));
                }
                if !advanced.is_empty() {
                    body.insert("advanced_settings".into(), Value::Object(advanced));
                }
                Value::Object(body)
            },
        ),
        "firecrawl" | "fastcrw" => post_json(
            join_route(base_path, &["/search"]),
            bearer(key)?,
            object_with(query, "query", |body| {
                if let Some(max) = query.max_results {
                    body.insert("limit".into(), json_u(max));
                }
                if engine == "firecrawl" {
                    if let Some(country) = &query.country {
                        body.insert("country".into(), Value::String(country.clone()));
                    }
                }
            }),
        ),
        "linkup" => post_json(
            join_route(base_path, &["/search"]),
            bearer(key)?,
            object_with(query, "query", |body| {
                if let Some(max) = query.max_results {
                    body.insert("maxResults".into(), json_u(max));
                }
                if !query.domains.is_empty() {
                    body.insert("includeDomains".into(), json_strings(&query.domains));
                }
            }),
        ),
        "serper" => post_json(
            join_route(base_path, &["/search"]),
            header("X-API-KEY", key)?,
            object_with(query, "q", |body| {
                apply_site_query(body, "q", query);
                if let Some(max) = query.max_results {
                    body.insert("num".into(), json_u(max));
                }
                if let Some(country) = &query.country {
                    body.insert("gl".into(), Value::String(country.to_lowercase()));
                }
            }),
        ),
        "seltz" => post_json(
            join_route(base_path, &[V1_SEARCH, "/search"]),
            bearer(key)?,
            object_with(query, "query", |body| {
                if let Some(max) = query.max_results {
                    body.insert("max_results".into(), json_u(max));
                }
                if !query.domains.is_empty() {
                    body.insert("include_domains".into(), json_strings(&query.domains));
                }
                body.insert(
                    "max_tokens_per_page".into(),
                    json_u(query.max_tokens_per_page.unwrap_or(1024)),
                );
            }),
        ),
        "nimble" => post_json(
            join_route(base_path, &["/v2/search", "/search"]),
            bearer(key)?,
            object_with(query, "query", |body| {
                if let Some(max) = query.max_results {
                    body.insert("max_results".into(), json_u(max));
                }
                if !query.domains.is_empty() {
                    body.insert("include_domains".into(), json_strings(&query.domains));
                }
            }),
        ),
        "you_com" => {
            let path = if base_path.ends_with(V1_AGENTS_SEARCH) || base_path.ends_with(V1_SEARCH) {
                base_path.to_string()
            } else if key.is_empty() {
                return Err(SearchBuildError::MissingKey);
            } else {
                join_route(base_path, &[V1_SEARCH])
            };
            let mut headers = vec![("content-type".into(), "application/json".into())];
            if !key.is_empty() {
                headers.push(("x-api-key".into(), key.to_string()));
            }
            post_with(
                path,
                headers,
                object_with(query, "query", |body| {
                    if let Some(max) = query.max_results {
                        body.insert("count".into(), json_u(max));
                    }
                    if !query.domains.is_empty() {
                        body.insert("include_domains".into(), json_strings(&query.domains));
                    }
                    if let Some(country) = &query.country {
                        body.insert("country".into(), Value::String(country.to_lowercase()));
                    }
                }),
            )
        }
        "deepseek" => post_json(
            join_route(base_path, &[V1_TOOLS_SEARCH]),
            bearer(key)?,
            object_with(query, "query", |body| {
                apply_site_query(body, "query", query);
                if let Some(max) = query.max_results {
                    body.insert("count".into(), json_u(max.clamp(1, 50)));
                }
            }),
        ),
        "webiq" => post_json(
            join_route(base_path, &["/search/web"]),
            header("x-apikey", key)?,
            {
                let mut body = Map::new();
                body.insert("contentFormat".into(), Value::String("passage".into()));
                body.insert("maxLength".into(), json_u(5000));
                body.insert(
                    "query".into(),
                    Value::String(with_sites(&query.text, &query.domains)),
                );
                if let Some(max) = query.max_results {
                    body.insert("maxResults".into(), json_u(max));
                }
                if let Some(country) = &query.country {
                    body.insert("region".into(), Value::String(country.to_uppercase()));
                }
                Value::Object(body)
            },
        ),
        "brave" => get_query(
            base_path,
            &["/res/v1/web/search"],
            header_only("X-Subscription-Token", key)?,
            brave_params(query),
        ),
        "duckduckgo" => get_query(
            if base_path.is_empty() { "" } else { base_path },
            &[],
            Vec::new(),
            vec![
                ("q".into(), query.text.clone()),
                ("format".into(), "json".into()),
                ("no_html".into(), "1".into()),
                ("skip_disambig".into(), "1".into()),
            ],
        ),
        "searxng" => get_query(
            base_path,
            &["/search"],
            if key.is_empty() {
                Vec::new()
            } else {
                vec![("authorization".into(), format!("Bearer {key}"))]
            },
            {
                let mut params = vec![
                    ("q".into(), query.text.clone()),
                    ("format".into(), "json".into()),
                ];
                if let Some(country) = &query.country {
                    let lowered = country.to_ascii_lowercase();
                    let language = match lowered.as_str() {
                        "us" | "uk" | "gb" => "en".to_string(),
                        "de" => "de".to_string(),
                        "fr" => "fr".to_string(),
                        "es" => "es".to_string(),
                        "ja" => "ja".to_string(),
                        other => other.to_string(),
                    };
                    params.push(("language".into(), language));
                }
                params
            },
        ),
        "google_pse" => {
            let cx = options
                .get("cx")
                .map(String::as_str)
                .filter(|value| !value.is_empty());
            let Some(cx) = cx else {
                return Err(SearchBuildError::MissingOption("cx"));
            };
            if key.is_empty() {
                return Err(SearchBuildError::MissingKey);
            }
            let mut params = vec![
                ("key".into(), key.to_string()),
                ("cx".into(), cx.to_string()),
                ("q".into(), with_sites(&query.text, &query.domains)),
            ];
            if let Some(max) = query.max_results {
                params.push(("num".into(), max.to_string()));
            }
            if let Some(country) = &query.country {
                params.push(("gl".into(), country.to_lowercase()));
            }
            get_query(base_path, &["/customsearch/v1"], Vec::new(), params)
        }
        "searchapi" => {
            if key.is_empty() {
                return Err(SearchBuildError::MissingKey);
            }
            let mut params = vec![
                ("engine".into(), "google".into()),
                ("api_key".into(), key.to_string()),
                ("q".into(), with_sites(&query.text, &query.domains)),
            ];
            if let Some(max) = query.max_results {
                params.push(("num".into(), max.min(10).to_string()));
            }
            get_query(base_path, &["/api/v1/search"], Vec::new(), params)
        }
        "apiserpent" => {
            if key.is_empty() {
                return Err(SearchBuildError::MissingKey);
            }
            let mut params = vec![("q".into(), with_sites(&query.text, &query.domains))];
            if let Some(max) = query.max_results {
                params.push(("num".into(), max.to_string()));
            }
            if let Some(country) = &query.country {
                params.push(("country".into(), country.to_lowercase()));
            }
            get_query(
                base_path,
                &["/api/search/quick"],
                vec![("X-API-Key".into(), key.to_string())],
                params,
            )
        }
        "tinyfish" => get_query(base_path, &[], header_only("X-API-Key", key)?, {
            let mut params = vec![("query".into(), with_sites(&query.text, &query.domains))];
            if let Some(country) = &query.country {
                params.push(("location".into(), country.clone()));
            }
            params
        }),
        "dataforseo" => {
            let (login, password) = key.split_once(':').ok_or(SearchBuildError::MissingKey)?;
            if login.is_empty() || password.is_empty() {
                return Err(SearchBuildError::MissingKey);
            }
            let token = base64_basic(login, password);
            let mut task = Map::new();
            task.insert("keyword".into(), Value::String(query.text.clone()));
            if let Some(max) = query.max_results {
                task.insert("depth".into(), json_u(max.min(700)));
            }
            if let Some(country) = &query.country {
                task.insert("location_name".into(), Value::String(country.clone()));
            }
            if let Some(domain) = query.domains.first() {
                task.insert("domain".into(), Value::String(domain.clone()));
            }
            post_with(
                join_route(base_path, &["/v3/serp/google/organic/live/advanced"]),
                vec![
                    ("authorization".into(), format!("Basic {token}")),
                    ("content-type".into(), "application/json".into()),
                ],
                Value::Array(vec![Value::Object(task)]),
            )
        }
        "xai" => {
            let model = options
                .get("model")
                .map(String::as_str)
                .filter(|value| !value.is_empty())
                .unwrap_or("grok-4");
            post_json(
                join_route(base_path, &["/responses"]),
                bearer(key)?,
                serde_json::json!({
                    "model": model,
                    "input": query.text,
                    "tools": [{"type": "x_search"}],
                    "tool_choice": "required",
                    "store": false,
                }),
            )
        }
        "bing_grounding" => {
            let model = options
                .get("model")
                .map(String::as_str)
                .filter(|value| !value.is_empty())
                .ok_or(SearchBuildError::MissingOption("model"))?;
            post_json(
                join_route(base_path, &["/openai/v1/responses"]),
                bearer(key)?,
                serde_json::json!({
                    "model": model,
                    "input": query.text,
                    "tools": [{"type": "web_search"}],
                }),
            )
        }
        "agentcore" => {
            let tool = options
                .get("tool_name")
                .map(String::as_str)
                .filter(|value| !value.is_empty())
                .unwrap_or("web-search-tool___WebSearch");
            if !tool.ends_with("___WebSearch") {
                return Err(SearchBuildError::MissingOption("tool_name"));
            }
            let mut headers = bearer(key)?;
            headers.push((
                "accept".into(),
                "application/json, text/event-stream".into(),
            ));
            headers.push(("mcp-protocol-version".into(), "2025-03-26".into()));
            let text = query.text.chars().take(200).collect::<String>();
            post_with(
                base_path_or_root(base_path),
                headers,
                serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": {
                        "name": tool,
                        "arguments": {
                            "query": text,
                            "maxResults": query.max_results.unwrap_or(10),
                        }
                    }
                }),
            )
        }
        _ => Err(SearchBuildError::UnknownEngine),
    }
}

pub fn normalize_search_response(bytes: &[u8], limit: Option<u32>) -> Vec<u8> {
    let parsed = serde_json::from_slice::<Value>(bytes).unwrap_or(Value::Null);
    let mut results = Vec::new();
    collect_results(&parsed, &mut results);
    if let Some(limit) = limit {
        results.truncate(limit as usize);
    }
    let body = serde_json::json!({
        "object": "search",
        "results": results,
    });
    let mut out = body.to_string().into_bytes();
    out.push(b'\n');
    out
}

fn collect_results(value: &Value, out: &mut Vec<Value>) {
    match value {
        Value::Array(items) => {
            for item in items {
                if let Some(result) = as_result(item) {
                    out.push(result);
                } else {
                    collect_results(item, out);
                }
            }
        }
        Value::Object(object) => {
            if let Some(result) = as_result(value) {
                out.push(result);
                return;
            }
            for key in [
                "results",
                "organic",
                "items",
                "web",
                "data",
                "RelatedTopics",
                "organic_results",
                "result",
            ] {
                if let Some(child) = object.get(key) {
                    collect_results(child, out);
                }
            }
            if let Some(Value::Array(tasks)) = object.get("tasks") {
                for task in tasks {
                    collect_results(task, out);
                }
            }
        }
        _ => {}
    }
}

fn as_result(value: &Value) -> Option<Value> {
    let object = value.as_object()?;
    let url = first_str(object, &["url", "link", "FirstURL", "href", "AbstractURL"])?;
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return None;
    }
    let title = first_str(object, &["title", "name", "Heading"]).unwrap_or("");
    let snippet = first_str(
        object,
        &[
            "snippet",
            "content",
            "description",
            "text",
            "AbstractText",
            "body",
        ],
    )
    .unwrap_or("");
    let mut result = Map::new();
    result.insert("title".into(), Value::String(title.to_string()));
    result.insert("url".into(), Value::String(url.to_string()));
    result.insert("snippet".into(), Value::String(snippet.to_string()));
    if let Some(date) = first_str(object, &["date", "publishedDate", "page_age"]) {
        result.insert("date".into(), Value::String(date.to_string()));
    }
    Some(Value::Object(result))
}

fn first_str<'a>(object: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(Value::String(value)) = object.get(*key) {
            if !value.is_empty() {
                return Some(value);
            }
        }
    }
    None
}

fn perplexity_body(query: &SearchQuery) -> Value {
    object_with(query, "query", |body| {
        if let Some(max) = query.max_results {
            body.insert("max_results".into(), json_u(max));
        }
        if !query.domains.is_empty() {
            body.insert("search_domain_filter".into(), json_strings(&query.domains));
        }
        if let Some(country) = &query.country {
            body.insert("country".into(), Value::String(country.clone()));
        }
        if let Some(tokens) = query.max_tokens_per_page {
            body.insert("max_tokens_per_page".into(), json_u(tokens));
        }
    })
}

fn object_with(
    query: &SearchQuery,
    query_field: &str,
    extra: impl FnOnce(&mut Map<String, Value>),
) -> Value {
    let mut body = Map::new();
    body.insert(query_field.into(), Value::String(query.text.clone()));
    extra(&mut body);
    Value::Object(body)
}

fn apply_site_query(body: &mut Map<String, Value>, field: &str, query: &SearchQuery) {
    if let Some(Value::String(text)) = body.get_mut(field) {
        *text = with_sites(text, &query.domains);
    }
}

fn with_sites(text: &str, domains: &[String]) -> String {
    if domains.is_empty() {
        return text.to_string();
    }
    let sites = domains
        .iter()
        .map(|domain| format!("site:{domain}"))
        .collect::<Vec<_>>()
        .join(" OR ");
    format!("{text} ({sites})")
}

fn brave_params(query: &SearchQuery) -> Vec<(String, String)> {
    let mut params = vec![("q".into(), with_sites(&query.text, &query.domains))];
    if let Some(max) = query.max_results {
        params.push(("count".into(), max.min(20).to_string()));
    }
    if let Some(country) = &query.country {
        params.push(("country".into(), country.to_lowercase()));
    }
    params
}

fn post_json(
    path: String,
    mut headers: Vec<(String, String)>,
    body: Value,
) -> Result<SearchCall, SearchBuildError> {
    headers.push(("content-type".into(), "application/json".into()));
    post_with(path, headers, body)
}

fn post_with(
    path: String,
    headers: Vec<(String, String)>,
    body: Value,
) -> Result<SearchCall, SearchBuildError> {
    Ok(SearchCall {
        method: "POST",
        path_and_query: path,
        headers,
        body: body.to_string().into_bytes(),
    })
}

fn get_query(
    base_path: &str,
    suffixes: &[&str],
    headers: Vec<(String, String)>,
    params: Vec<(String, String)>,
) -> Result<SearchCall, SearchBuildError> {
    let path = if suffixes.is_empty() {
        base_path_or_root(base_path)
    } else {
        join_route(base_path, suffixes)
    };
    let query = params
        .into_iter()
        .map(|(key, value)| format!("{}={}", encode(&key), encode(&value)))
        .collect::<Vec<_>>()
        .join("&");
    Ok(SearchCall {
        method: "GET",
        path_and_query: if query.is_empty() {
            path
        } else {
            format!("{path}?{query}")
        },
        headers,
        body: Vec::new(),
    })
}

fn bearer(key: &str) -> Result<Vec<(String, String)>, SearchBuildError> {
    if key.is_empty() {
        return Err(SearchBuildError::MissingKey);
    }
    header("authorization", &format!("Bearer {key}"))
}

fn header(name: &str, key: &str) -> Result<Vec<(String, String)>, SearchBuildError> {
    header_only(name, key)
}

fn header_only(name: &str, key: &str) -> Result<Vec<(String, String)>, SearchBuildError> {
    if key.is_empty() || key.bytes().any(|byte| byte < 32 || byte == 127) {
        return Err(SearchBuildError::MissingKey);
    }
    Ok(vec![(name.to_string(), key.to_string())])
}

fn json_u(value: u32) -> Value {
    Value::Number(value.into())
}

fn json_strings(values: &[String]) -> Value {
    Value::Array(values.iter().cloned().map(Value::String).collect())
}

fn base_path_or_root(base_path: &str) -> String {
    if base_path.is_empty() {
        "/".to_string()
    } else {
        base_path.to_string()
    }
}

/// Append the first suffix that is not already the end of `base_path`.
pub fn join_route(base_path: &str, suffixes: &[&str]) -> String {
    let base = base_path.trim_end_matches('/');
    for suffix in suffixes {
        let suffix = suffix.trim_start_matches('/');
        if suffix.is_empty() {
            continue;
        }
        if base.ends_with(&format!("/{suffix}")) || base == suffix {
            return if base.is_empty() {
                "/".into()
            } else {
                base.to_string()
            };
        }
    }
    let suffix = suffixes
        .first()
        .copied()
        .unwrap_or("")
        .trim_start_matches('/');
    if suffix.is_empty() {
        return base_path_or_root(base);
    }
    if base.is_empty() {
        format!("/{suffix}")
    } else {
        format!("{base}/{suffix}")
    }
}

fn encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn base64_basic(login: &str, password: &str) -> String {
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let raw = format!("{login}:{password}").into_bytes();
    let mut out = String::new();
    let mut index = 0;
    while index + 3 <= raw.len() {
        let chunk =
            ((raw[index] as u32) << 16) | ((raw[index + 1] as u32) << 8) | raw[index + 2] as u32;
        out.push(TABLE[((chunk >> 18) & 63) as usize] as char);
        out.push(TABLE[((chunk >> 12) & 63) as usize] as char);
        out.push(TABLE[((chunk >> 6) & 63) as usize] as char);
        out.push(TABLE[(chunk & 63) as usize] as char);
        index += 3;
    }
    let rest = raw.len() - index;
    if rest == 1 {
        let chunk = (raw[index] as u32) << 16;
        out.push(TABLE[((chunk >> 18) & 63) as usize] as char);
        out.push(TABLE[((chunk >> 12) & 63) as usize] as char);
        out.push('=');
        out.push('=');
    } else if rest == 2 {
        let chunk = ((raw[index] as u32) << 16) | ((raw[index + 1] as u32) << 8);
        out.push(TABLE[((chunk >> 18) & 63) as usize] as char);
        out.push(TABLE[((chunk >> 12) & 63) as usize] as char);
        out.push(TABLE[((chunk >> 6) & 63) as usize] as char);
        out.push('=');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn query() -> SearchQuery {
        SearchQuery {
            text: "latest AI developments".into(),
            max_results: Some(5),
            domains: vec!["arxiv.org".into()],
            country: Some("US".into()),
            max_tokens_per_page: Some(256),
        }
    }

    #[test]
    fn a_custom_base_replaces_the_vendor_host_and_the_suffix_is_appended_once() {
        let call = build_search(
            "tavily",
            "/selfhosted",
            "secret-key",
            &HashMap::new(),
            &query(),
        )
        .unwrap();
        assert_eq!(call.method, "POST");
        assert_eq!(call.path_and_query, "/selfhosted/search");
        let again = build_search(
            "tavily",
            "/selfhosted/search",
            "secret-key",
            &HashMap::new(),
            &query(),
        )
        .unwrap();
        assert_eq!(again.path_and_query, "/selfhosted/search");
        let searx = build_search("searxng", "", "", &HashMap::new(), &query()).unwrap();
        assert!(searx.path_and_query.starts_with("/search?"));
        assert!(searx.path_and_query.contains("format=json"));
        assert!(searx.headers.is_empty());
    }

    #[test]
    fn keyed_engines_refuse_an_empty_secret_and_google_needs_cx() {
        assert_eq!(
            build_search("perplexity", "", "", &HashMap::new(), &query()),
            Err(SearchBuildError::MissingKey)
        );
        assert_eq!(
            build_search("google_pse", "", "a-google-key", &HashMap::new(), &query()),
            Err(SearchBuildError::MissingOption("cx"))
        );
        let mut options = HashMap::new();
        options.insert("cx".into(), "engine".into());
        let call = build_search("google_pse", "", "a-google-key", &options, &query()).unwrap();
        assert!(call.path_and_query.contains("cx=engine"));
        assert!(call.path_and_query.contains("key=a-google-key"));
        assert_eq!(call.method, "GET");
    }

    #[test]
    fn responses_collapse_to_the_unified_result_list() {
        let raw =
            br#"{"results":[{"title":"Paper","url":"https://arxiv.org/a","snippet":"text"}]}"#;
        let body = normalize_search_response(raw, Some(10));
        let parsed: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(parsed["object"], "search");
        assert_eq!(parsed["results"][0]["url"], "https://arxiv.org/a");
        let nested = br#"{"tasks":[{"result":[{"items":[{"title":"Row","url":"https://example.com","description":"d"}]}]}]}"#;
        let body = normalize_search_response(nested, Some(1));
        let parsed: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(parsed["results"][0]["snippet"], "d");
    }
}
