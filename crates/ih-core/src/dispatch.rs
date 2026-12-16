//! Family dispatch. The path chooses the family. `anthropic-version` chooses
//! the models-list shape.

use crate::provider::{ProtocolFamily, COUNT_TOKENS};
use crate::Capability;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dispatch {
    Forward {
        family: ProtocolFamily,
        capability: Capability,
    },
    NotImplemented {
        family: ProtocolFamily,
    },
    NotFound {
        family: ProtocolFamily,
    },
    /// Catalog list. The shape follows `anthropic-version`.
    Models {
        anthropic_shape: bool,
    },
    Unknown,
}

pub fn classify(method: &str, path: &str, anthropic_version_present: bool) -> Dispatch {
    if path == "/v1/messages/batches" || path.starts_with("/v1/messages/batches/") {
        return Dispatch::NotImplemented {
            family: ProtocolFamily::Anthropic,
        };
    }
    if path == "/v1/messages/count_tokens" && method == "POST" {
        return Dispatch::Forward {
            family: ProtocolFamily::Anthropic,
            capability: COUNT_TOKENS,
        };
    }
    if path == "/v1/messages" && method == "POST" {
        return Dispatch::Forward {
            family: ProtocolFamily::Anthropic,
            capability: Capability::TextChat,
        };
    }
    if path == "/v1/messages" || path.starts_with("/v1/messages/") {
        return Dispatch::NotFound {
            family: ProtocolFamily::Anthropic,
        };
    }
    if path == "/v1/chat/completions" && method == "POST" {
        return Dispatch::Forward {
            family: ProtocolFamily::Openai,
            capability: Capability::TextChat,
        };
    }
    if path == "/v1/embeddings" && method == "POST" {
        return Dispatch::Forward {
            family: ProtocolFamily::Openai,
            capability: Capability::TextEmbeddings,
        };
    }
    if path == "/v1/models" || path.starts_with("/v1/models/") {
        return Dispatch::Models {
            anthropic_shape: anthropic_version_present,
        };
    }
    Dispatch::Unknown
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn family_table_pins_batches_models_and_count_tokens() {
        assert_eq!(
            classify("POST", "/v1/messages/batches", false),
            Dispatch::NotImplemented {
                family: ProtocolFamily::Anthropic,
            }
        );
        assert_eq!(
            classify("POST", "/v1/messages/batches/abc", false),
            Dispatch::NotImplemented {
                family: ProtocolFamily::Anthropic,
            }
        );
        assert_eq!(
            classify("GET", "/v1/messages/batches", true),
            Dispatch::NotImplemented {
                family: ProtocolFamily::Anthropic,
            }
        );

        let count = classify("POST", "/v1/messages/count_tokens", false);
        assert_eq!(
            count,
            Dispatch::Forward {
                family: ProtocolFamily::Anthropic,
                capability: COUNT_TOKENS,
            }
        );
        assert_ne!(
            count,
            Dispatch::Forward {
                family: ProtocolFamily::Anthropic,
                capability: Capability::TextChat,
            }
        );
        assert_eq!(
            classify("GET", "/v1/messages/count_tokens", false),
            Dispatch::NotFound {
                family: ProtocolFamily::Anthropic,
            }
        );

        assert_eq!(
            classify("POST", "/v1/messages", false),
            Dispatch::Forward {
                family: ProtocolFamily::Anthropic,
                capability: Capability::TextChat,
            }
        );
        assert_eq!(
            classify("GET", "/v1/messages", true),
            Dispatch::NotFound {
                family: ProtocolFamily::Anthropic,
            }
        );
        assert_eq!(
            classify("POST", "/v1/messages/other", false),
            Dispatch::NotFound {
                family: ProtocolFamily::Anthropic,
            }
        );

        assert_eq!(
            classify("POST", "/v1/chat/completions", true),
            Dispatch::Forward {
                family: ProtocolFamily::Openai,
                capability: Capability::TextChat,
            }
        );
        assert_eq!(
            classify("GET", "/v1/chat/completions", false),
            Dispatch::Unknown
        );

        assert_eq!(
            classify("GET", "/v1/models", false),
            Dispatch::Models {
                anthropic_shape: false,
            }
        );
        assert_eq!(
            classify("GET", "/v1/models", true),
            Dispatch::Models {
                anthropic_shape: true,
            }
        );
        assert_eq!(
            classify("GET", "/v1/models/fixture-model", true),
            Dispatch::Models {
                anthropic_shape: true,
            }
        );
        assert_eq!(
            classify("GET", "/v1/models/fixture-model", false),
            Dispatch::Models {
                anthropic_shape: false,
            }
        );
        assert_eq!(classify("GET", "/v1/models-extra", true), Dispatch::Unknown);
        assert_eq!(
            classify("POST", "/v1/embeddings", false),
            Dispatch::Forward {
                family: ProtocolFamily::Openai,
                capability: Capability::TextEmbeddings,
            }
        );
        assert_eq!(classify("GET", "/v1/embeddings", false), Dispatch::Unknown);
    }
}
