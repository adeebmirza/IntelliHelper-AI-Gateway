//! Anthropic Messages passthrough. The original bytes are forwarded.
//! There is no OpenAI translation.

use ih_core::{
    Capability, HeaderValue, PreparedCall, ProtocolFamily, ProviderAdapter, ProviderError,
    ProviderKind, SecretString, StreamUsage, UsageParser, COUNT_TOKENS,
};

pub const API_KEY: &str = "x-api-key";
pub const VERSION: &str = "anthropic-version";

pub struct AnthropicAdapter {
    secret: SecretString,
    /// From the credential. Not a version matched in this file.
    version_default: Option<String>,
}

impl AnthropicAdapter {
    pub fn new(secret: SecretString, version_default: Option<String>) -> Self {
        Self {
            secret,
            version_default,
        }
    }
}

pub fn messages_path(base_path: &str) -> String {
    join(base_path, "messages")
}

pub fn count_tokens_path(base_path: &str) -> String {
    join(base_path, "messages/count_tokens")
}

fn join(base_path: &str, suffix: &str) -> String {
    let base = base_path.trim_end_matches('/');
    if base.is_empty() {
        format!("/{suffix}")
    } else {
        format!("{base}/{suffix}")
    }
}

impl ProviderAdapter for AnthropicAdapter {
    fn id(&self) -> ProviderKind {
        ProviderKind::Anthropic
    }

    fn family(&self) -> ProtocolFamily {
        ProtocolFamily::Anthropic
    }

    fn capabilities(&self) -> &'static [Capability] {
        &[Capability::TextChat, COUNT_TOKENS]
    }

    fn prepare(&self, call: &mut PreparedCall) -> Result<(), ProviderError> {
        if call.family != ProtocolFamily::Anthropic {
            return Err(ProviderError::Unsupported);
        }
        call.path_and_query = match call.capability {
            Capability::TextChat => messages_path(&call.path_and_query),
            capability if capability == COUNT_TOKENS => count_tokens_path(&call.path_and_query),
            _ => return Err(ProviderError::Unsupported),
        };
        let key = HeaderValue::from_str(self.secret.expose()).map_err(|_| ProviderError::Header)?;
        call.headers.insert(API_KEY, key);
        if !call.headers.contains_key(VERSION) {
            if let Some(version) = &self.version_default {
                let value = HeaderValue::from_str(version).map_err(|_| ProviderError::Header)?;
                call.headers.insert(VERSION, value);
            }
        }
        Ok(())
    }

    fn usage_parser(&self) -> Box<dyn UsageParser> {
        Box::new(StreamUsage::new())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ih_core::{Bytes, HeaderMap, Method, Timeouts};
    use std::time::{Duration, Instant};

    #[test]
    fn joins_messages_paths() {
        assert_eq!(messages_path("/v1"), "/v1/messages");
        assert_eq!(messages_path(""), "/messages");
        assert_eq!(count_tokens_path("/v1/"), "/v1/messages/count_tokens");
    }

    #[test]
    fn prepare_sets_the_credential_version_when_the_client_omits_it() {
        let adapter = AnthropicAdapter::new(
            SecretString::new("provider-secret".to_string()),
            Some("2099-01-01".to_string()),
        );
        assert_eq!(adapter.family(), ProtocolFamily::Anthropic);
        assert!(adapter.capabilities().contains(&COUNT_TOKENS));
        let mut call = sample(Capability::TextChat);
        let pinned = call.pinned;
        let server = call.server_name.clone();
        let body = call.body.clone();
        adapter.prepare(&mut call).unwrap();
        assert_eq!(call.path_and_query, "/v1/messages");
        assert_eq!(call.pinned, pinned);
        assert_eq!(call.server_name, server);
        assert_eq!(call.body, body);
        assert_eq!(
            call.headers.get(API_KEY).unwrap().to_str().unwrap(),
            "provider-secret"
        );
        assert_eq!(
            call.headers.get(VERSION).unwrap().to_str().unwrap(),
            "2099-01-01"
        );
        assert!(call.headers.get("authorization").is_none());
    }

    #[test]
    fn prepare_keeps_a_client_version_and_count_tokens_path() {
        let adapter = AnthropicAdapter::new(
            SecretString::new("provider-secret".to_string()),
            Some("2099-01-01".to_string()),
        );
        let mut call = sample(COUNT_TOKENS);
        call.headers
            .insert(VERSION, HeaderValue::from_static("2026-10-21"));
        adapter.prepare(&mut call).unwrap();
        assert_eq!(call.path_and_query, "/v1/messages/count_tokens");
        assert_eq!(
            call.headers.get(VERSION).unwrap().to_str().unwrap(),
            "2026-10-21"
        );
    }

    fn sample(capability: Capability) -> PreparedCall {
        PreparedCall {
            method: Method::POST,
            path_and_query: "/v1".to_string(),
            server_name: "127.0.0.1".to_string(),
            pinned: "127.0.0.1:9".parse().unwrap(),
            headers: HeaderMap::new(),
            body: Bytes::from_static(b"{\"model\":\"m\"}"),
            content_length: 13,
            timeouts: Timeouts {
                connect: Duration::from_secs(2),
                headers: Duration::from_secs(30),
                idle: Duration::from_secs(60),
                total_deadline: Instant::now(),
            },
            family: ProtocolFamily::Anthropic,
            capability,
        }
    }
}
