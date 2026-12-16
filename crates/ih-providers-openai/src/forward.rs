//! OpenAI chat and embeddings passthrough. The original bytes are forwarded.
//! Model rewrite and `include_usage` splicing are later phases.

use ih_core::{
    Capability, HeaderValue, PreparedCall, ProtocolFamily, ProviderAdapter, ProviderError,
    ProviderKind, SecretString, StreamUsage, UsageParser,
};

pub const AUTHORIZATION: &str = "authorization";

pub struct OpenAiAdapter {
    secret: SecretString,
}

impl OpenAiAdapter {
    pub fn new(secret: SecretString) -> Self {
        Self { secret }
    }
}

pub fn chat_completions_path(base_path: &str) -> String {
    join(base_path, "chat/completions")
}

pub fn embeddings_path(base_path: &str) -> String {
    join(base_path, "embeddings")
}

fn join(base_path: &str, suffix: &str) -> String {
    let base = base_path.trim_end_matches('/');
    if base.is_empty() {
        format!("/{suffix}")
    } else {
        format!("{base}/{suffix}")
    }
}

/// Value of the upstream `Authorization` header. Do not log the result.
pub fn bearer(secret: &str) -> String {
    format!("Bearer {secret}")
}

impl ProviderAdapter for OpenAiAdapter {
    fn id(&self) -> ProviderKind {
        ProviderKind::Openai
    }

    fn family(&self) -> ProtocolFamily {
        ProtocolFamily::Openai
    }

    fn capabilities(&self) -> &'static [Capability] {
        &[Capability::TextChat, Capability::TextEmbeddings]
    }

    fn prepare(&self, call: &mut PreparedCall) -> Result<(), ProviderError> {
        if call.family != ProtocolFamily::Openai {
            return Err(ProviderError::Unsupported);
        }
        call.path_and_query = match call.capability {
            Capability::TextChat => chat_completions_path(&call.path_and_query),
            Capability::TextEmbeddings => embeddings_path(&call.path_and_query),
            _ => return Err(ProviderError::Unsupported),
        };
        let value = HeaderValue::from_str(&bearer(self.secret.expose()))
            .map_err(|_| ProviderError::Header)?;
        call.headers.insert(AUTHORIZATION, value);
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
    fn joins_chat_path() {
        assert_eq!(chat_completions_path("/v1"), "/v1/chat/completions");
        assert_eq!(chat_completions_path("/v1/"), "/v1/chat/completions");
        assert_eq!(chat_completions_path(""), "/chat/completions");
        assert_eq!(embeddings_path("/v1"), "/v1/embeddings");
        assert_eq!(embeddings_path("/v1/"), "/v1/embeddings");
    }

    #[test]
    fn prepare_sets_bearer_and_leaves_the_pin() {
        let adapter = OpenAiAdapter::new(SecretString::new("provider-secret".to_string()));
        assert_eq!(adapter.id(), ProviderKind::Openai);
        assert_eq!(adapter.family(), ProtocolFamily::Openai);
        assert_eq!(
            adapter.capabilities(),
            &[Capability::TextChat, Capability::TextEmbeddings]
        );
        let mut call = sample();
        let pinned = call.pinned;
        let server = call.server_name.clone();
        let body = call.body.clone();
        adapter.prepare(&mut call).unwrap();
        assert_eq!(call.path_and_query, "/v1/chat/completions");
        call.capability = Capability::TextEmbeddings;
        call.path_and_query = "/v1".to_string();
        adapter.prepare(&mut call).unwrap();
        assert_eq!(call.path_and_query, "/v1/embeddings");
        assert_eq!(call.pinned, pinned);
        assert_eq!(call.server_name, server);
        assert_eq!(call.body, body);
        let auth = call.headers.get(AUTHORIZATION).unwrap().to_str().unwrap();
        assert_eq!(auth, "Bearer provider-secret");
        assert!(call.headers.get("x-api-key").is_none());
        assert!(call.headers.get("anthropic-version").is_none());
        let mut usage = adapter.usage_parser();
        usage.observe(b"{}");
        assert_eq!(usage.usage().input_tokens, 0);
    }

    fn sample() -> PreparedCall {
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
            family: ProtocolFamily::Openai,
            capability: Capability::TextChat,
        }
    }
}
