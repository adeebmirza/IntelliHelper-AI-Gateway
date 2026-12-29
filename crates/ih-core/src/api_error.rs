//! Error bodies the gateway itself generates. Success bodies are never wrapped.
//! OpenAI routes use the OpenAI shape. Anthropic routes use the Anthropic shape.
//! A path that belongs to neither vendor uses the neutral shape.

use crate::ProtocolFamily;

pub struct ErrorBody {
    pub status: u16,
    pub json: Vec<u8>,
    pub retry_after: Option<u16>,
}

/// The vendor shape a gateway-generated error body takes. A reserved modality
/// path is not an OpenAI or an Anthropic path, so it answers in the neutral
/// shape.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorShape {
    Openai,
    Anthropic,
    Neutral,
}

impl From<ProtocolFamily> for ErrorShape {
    fn from(family: ProtocolFamily) -> Self {
        match family {
            ProtocolFamily::Openai => Self::Openai,
            ProtocolFamily::Anthropic => Self::Anthropic,
        }
    }
}

fn openai(status: u16, message: &str, type_: &str, param: Option<&str>, code: &str) -> ErrorBody {
    let param_json = match param {
        Some(value) => format!("\"{}\"", escape(value)),
        None => "null".to_string(),
    };
    let json = format!(
        "{{\"error\":{{\"message\":\"{}\",\"type\":\"{}\",\"param\":{param_json},\"code\":\"{}\"}}}}",
        escape(message),
        escape(type_),
        escape(code)
    );
    ErrorBody {
        status,
        json: json.into_bytes(),
        retry_after: None,
    }
}

fn escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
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
    out
}

fn neutral(status: u16, code: &str, message: &str) -> ErrorBody {
    let json = format!(
        "{{\"error\":{{\"code\":\"{}\",\"message\":\"{}\"}}}}",
        escape(code),
        escape(message)
    );
    ErrorBody {
        status,
        json: json.into_bytes(),
        retry_after: None,
    }
}

pub fn invalid_json() -> ErrorBody {
    openai(
        400,
        "request body is not a single JSON object",
        "invalid_request_error",
        None,
        "invalid_json",
    )
}

pub fn wrong_type(field: &str) -> ErrorBody {
    openai(
        400,
        &format!("{field} has the wrong type"),
        "invalid_request_error",
        Some(field),
        "invalid_type",
    )
}

pub fn unsupported_encoding() -> ErrorBody {
    openai(
        415,
        "content-encoding is not supported",
        "invalid_request_error",
        None,
        "unsupported_encoding",
    )
}

pub fn request_too_large() -> ErrorBody {
    openai(
        413,
        "request body is too large",
        "invalid_request_error",
        None,
        "request_too_large",
    )
}

pub fn invalid_api_key() -> ErrorBody {
    openai(
        401,
        "invalid api key",
        "invalid_request_error",
        None,
        "invalid_api_key",
    )
}

pub fn gateway_not_ready() -> ErrorBody {
    openai(
        503,
        "snapshot is not loaded",
        "api_error",
        None,
        "gateway_not_ready",
    )
}

pub fn rate_limited(family: ProtocolFamily, budget: bool, retry_after: u16) -> ErrorBody {
    shaped_rate_limited(ErrorShape::from(family), budget, retry_after)
}

pub fn shaped_rate_limited(shape: ErrorShape, budget: bool, retry_after: u16) -> ErrorBody {
    let (message, code) = if budget {
        ("budget exceeded", "budget_exceeded")
    } else {
        ("rate limit exceeded", "rate_limit_exceeded")
    };
    let mut body = match shape {
        ErrorShape::Openai => openai(429, message, "invalid_request_error", None, code),
        ErrorShape::Anthropic => anthropic(429, message, "rate_limit_error"),
        ErrorShape::Neutral => neutral(429, code, message),
    };
    body.retry_after = Some(retry_after);
    body
}

pub fn overloaded() -> ErrorBody {
    let mut body = openai(
        503,
        "too many requests in flight",
        "api_error",
        None,
        "overloaded",
    );
    body.retry_after = Some(1);
    body
}

pub fn upstream_failed(timeout: bool) -> ErrorBody {
    if timeout {
        openai(
            504,
            "upstream timeout",
            "api_error",
            None,
            "upstream_timeout",
        )
    } else {
        openai(
            502,
            "upstream connection failed",
            "api_error",
            None,
            "upstream_connect",
        )
    }
}

pub fn not_found() -> ErrorBody {
    openai(
        404,
        "unknown route",
        "invalid_request_error",
        None,
        "model_not_found",
    )
}

/// SSE frame written after a 200 whose upstream then fails. No `data: [DONE]`.
pub fn openai_upstream_sse_error() -> &'static [u8] {
    b"data: {\"error\":{\"message\":\"upstream closed\",\"type\":\"upstream_error\",\"code\":\"upstream_error\"}}\n\n"
}

/// Anthropic mid-stream failure. `event: error`, then close. No `[DONE]`.
pub fn anthropic_upstream_sse_error() -> &'static [u8] {
    b"event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"api_error\",\"message\":\"upstream closed\"}}\n\n"
}

#[derive(Clone, Copy)]
pub enum RouteError {
    InvalidJson,
    WrongType(&'static str),
    UnsupportedEncoding,
    RequestTooLarge,
    InvalidApiKey,
    GatewayNotReady,
    Overloaded,
    UpstreamTimeout,
    UpstreamConnect,
    NotFound,
    NotImplemented,
    ModelNotAllowed,
    ModelNotFound,
    Forbidden,
}

pub fn route_error(family: ProtocolFamily, kind: RouteError) -> ErrorBody {
    shaped_error(ErrorShape::from(family), kind)
}

pub fn shaped_error(shape: ErrorShape, kind: RouteError) -> ErrorBody {
    match shape {
        ErrorShape::Openai => openai_kind(kind),
        ErrorShape::Anthropic => anthropic_kind(kind),
        ErrorShape::Neutral => neutral_kind(kind),
    }
}

fn openai_kind(kind: RouteError) -> ErrorBody {
    match kind {
        RouteError::InvalidJson => invalid_json(),
        RouteError::WrongType(field) => wrong_type(field),
        RouteError::UnsupportedEncoding => unsupported_encoding(),
        RouteError::RequestTooLarge => request_too_large(),
        RouteError::InvalidApiKey => invalid_api_key(),
        RouteError::GatewayNotReady => gateway_not_ready(),
        RouteError::Overloaded => overloaded(),
        RouteError::UpstreamTimeout => upstream_failed(true),
        RouteError::UpstreamConnect => upstream_failed(false),
        RouteError::NotFound => not_found(),
        RouteError::NotImplemented => openai(
            501,
            "not implemented",
            "invalid_request_error",
            None,
            "not_implemented",
        ),
        RouteError::ModelNotAllowed => openai(
            403,
            "model not allowed",
            "invalid_request_error",
            Some("model"),
            "model_not_allowed",
        ),
        RouteError::ModelNotFound => openai(
            404,
            "model not found",
            "invalid_request_error",
            Some("model"),
            "model_not_found",
        ),
        RouteError::Forbidden => openai(
            403,
            "ip not allowed",
            "invalid_request_error",
            None,
            "ip_not_allowed",
        ),
    }
}

fn anthropic(status: u16, message: &str, type_: &str) -> ErrorBody {
    let json = format!(
        "{{\"type\":\"error\",\"error\":{{\"type\":\"{}\",\"message\":\"{}\"}}}}",
        escape(type_),
        escape(message)
    );
    ErrorBody {
        status,
        json: json.into_bytes(),
        retry_after: None,
    }
}

fn anthropic_kind(kind: RouteError) -> ErrorBody {
    let retry = matches!(kind, RouteError::Overloaded);
    let mut body = match kind {
        RouteError::InvalidJson => anthropic(
            400,
            "request body is not a single JSON object",
            "invalid_request_error",
        ),
        RouteError::WrongType(field) => anthropic(
            400,
            &format!("{field} has the wrong type"),
            "invalid_request_error",
        ),
        RouteError::UnsupportedEncoding => anthropic(
            415,
            "content-encoding is not supported",
            "invalid_request_error",
        ),
        RouteError::RequestTooLarge => {
            anthropic(413, "request body is too large", "request_too_large")
        }
        RouteError::InvalidApiKey => anthropic(401, "invalid api key", "authentication_error"),
        RouteError::GatewayNotReady => anthropic(503, "snapshot is not loaded", "api_error"),
        RouteError::Overloaded => anthropic(503, "too many requests in flight", "api_error"),
        RouteError::UpstreamTimeout => anthropic(504, "upstream timeout", "timeout_error"),
        RouteError::UpstreamConnect => anthropic(502, "upstream connection failed", "api_error"),
        RouteError::NotFound => anthropic(404, "unknown route", "not_found_error"),
        RouteError::NotImplemented => anthropic(501, "not implemented", "not_implemented_error"),
        RouteError::ModelNotAllowed => anthropic(403, "model not allowed", "permission_error"),
        RouteError::ModelNotFound => anthropic(404, "model not found", "not_found_error"),
        RouteError::Forbidden => anthropic(403, "ip not allowed", "permission_error"),
    };
    if retry {
        body.retry_after = Some(1);
    }
    body
}

fn neutral_kind(kind: RouteError) -> ErrorBody {
    let mut body = match kind {
        RouteError::InvalidJson => neutral(
            400,
            "invalid_json",
            "request body is not a single JSON object",
        ),
        RouteError::WrongType(field) => {
            neutral(400, "invalid_type", &format!("{field} has the wrong type"))
        }
        RouteError::UnsupportedEncoding => neutral(
            415,
            "unsupported_encoding",
            "content-encoding is not supported",
        ),
        RouteError::RequestTooLarge => {
            neutral(413, "request_too_large", "request body is too large")
        }
        RouteError::InvalidApiKey => neutral(401, "invalid_api_key", "invalid api key"),
        RouteError::GatewayNotReady => neutral(503, "gateway_not_ready", "snapshot is not loaded"),
        RouteError::Overloaded => neutral(503, "overloaded", "too many requests in flight"),
        RouteError::UpstreamTimeout => neutral(504, "upstream_timeout", "upstream timeout"),
        RouteError::UpstreamConnect => {
            neutral(502, "upstream_connect", "upstream connection failed")
        }
        RouteError::NotFound => neutral(404, "not_found", "unknown route"),
        RouteError::NotImplemented => neutral(501, "not_implemented", "not implemented"),
        RouteError::ModelNotAllowed => neutral(403, "model_not_allowed", "model not allowed"),
        RouteError::ModelNotFound => neutral(404, "model_not_found", "model not found"),
        RouteError::Forbidden => neutral(403, "ip_not_allowed", "ip not allowed"),
    };
    if matches!(kind, RouteError::Overloaded) {
        body.retry_after = Some(1);
    }
    body
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ProtocolFamily;

    #[test]
    fn openai_shape_includes_code_and_null_param() {
        let body = invalid_api_key();
        let text = String::from_utf8(body.json).unwrap();
        assert_eq!(body.status, 401);
        assert!(text.contains(r#""code":"invalid_api_key""#));
        assert!(text.contains(r#""param":null"#));
        assert!(text.starts_with(r#"{"error":{"#));
    }

    #[test]
    fn wrong_type_names_the_field() {
        let text = String::from_utf8(wrong_type("stream").json).unwrap();
        assert!(text.contains(r#""param":"stream""#));
        assert!(text.contains(r#""code":"invalid_type""#));
    }

    #[test]
    fn anthropic_shape_has_no_code_field() {
        let body = route_error(ProtocolFamily::Anthropic, RouteError::InvalidApiKey);
        let text = String::from_utf8(body.json).unwrap();
        assert_eq!(body.status, 401);
        assert_eq!(
            text,
            r#"{"type":"error","error":{"type":"authentication_error","message":"invalid api key"}}"#
        );
        let missing = route_error(ProtocolFamily::Anthropic, RouteError::NotImplemented);
        assert_eq!(missing.status, 501);
        let text = String::from_utf8(missing.json).unwrap();
        assert_eq!(
            text,
            r#"{"type":"error","error":{"type":"not_implemented_error","message":"not implemented"}}"#
        );
        assert!(!text.contains("\"code\""));
        let limited = route_error(ProtocolFamily::Anthropic, RouteError::Overloaded);
        assert_eq!(limited.retry_after, Some(1));
    }

    #[test]
    fn a_forbidden_address_is_403_in_both_shapes() {
        let openai_body = route_error(ProtocolFamily::Openai, RouteError::Forbidden);
        let text = String::from_utf8(openai_body.json).unwrap();
        assert_eq!(openai_body.status, 403);
        assert!(text.contains(r#""code":"ip_not_allowed""#), "{text}");

        let anthropic_body = route_error(ProtocolFamily::Anthropic, RouteError::Forbidden);
        let text = String::from_utf8(anthropic_body.json).unwrap();
        assert_eq!(anthropic_body.status, 403);
        assert_eq!(
            text,
            r#"{"type":"error","error":{"type":"permission_error","message":"ip not allowed"}}"#
        );
    }

    #[test]
    fn a_neutral_body_carries_a_code_and_no_vendor_fields() {
        let body = shaped_error(ErrorShape::Neutral, RouteError::InvalidApiKey);
        assert_eq!(body.status, 401);
        assert_eq!(
            String::from_utf8(body.json).unwrap(),
            r#"{"error":{"code":"invalid_api_key","message":"invalid api key"}}"#
        );
        let limited = shaped_rate_limited(ErrorShape::Neutral, false, 7);
        assert_eq!(limited.status, 429);
        assert_eq!(limited.retry_after, Some(7));
        assert_eq!(
            String::from_utf8(limited.json).unwrap(),
            r#"{"error":{"code":"rate_limit_exceeded","message":"rate limit exceeded"}}"#
        );
        let forbidden = shaped_error(ErrorShape::Neutral, RouteError::Forbidden);
        assert_eq!(forbidden.status, 403);
        assert!(String::from_utf8(forbidden.json)
            .unwrap()
            .contains("ip_not_allowed"));
    }

    #[test]
    fn rate_limit_bodies_match_the_contract_fixtures() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../contracts/fixtures");
        let cases = [
            (ProtocolFamily::Openai, false, "openai/rate_limit.json"),
            (ProtocolFamily::Openai, true, "openai/budget.json"),
            (
                ProtocolFamily::Anthropic,
                false,
                "anthropic/rate_limit.json",
            ),
            (ProtocolFamily::Anthropic, true, "anthropic/budget.json"),
        ];
        for (family, budget, name) in cases {
            let body = rate_limited(family, budget, 1);
            assert_eq!(body.status, 429);
            assert_eq!(body.retry_after, Some(1));
            let fixture = std::fs::read_to_string(format!("{root}/{name}")).unwrap();
            let expected: serde_json::Value = serde_json::from_str(&fixture).unwrap();
            let actual: serde_json::Value = serde_json::from_slice(&body.json).unwrap();
            assert_eq!(actual, expected);
        }
    }
}
