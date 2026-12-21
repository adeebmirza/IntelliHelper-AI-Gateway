//! The OpenAI-family paths this crate registers. `route` answers `None` for a
//! path that belongs to another crate.

use ih_core::{single_segment, Capability, Dispatch, ModelTarget, ProtocolFamily};

pub const CHAT: &str = "/v1/chat/completions";
pub const EMBEDDINGS: &str = "/v1/embeddings";
pub const MODELS: &str = "/v1/models";

pub fn route(method: &str, path: &str) -> Option<Dispatch> {
    if method == "POST" && path == CHAT {
        return Some(Dispatch::Forward {
            family: ProtocolFamily::Openai,
            capability: Capability::TextChat,
            route: CHAT,
        });
    }
    if method == "POST" && path == EMBEDDINGS {
        return Some(Dispatch::Forward {
            family: ProtocolFamily::Openai,
            capability: Capability::TextEmbeddings,
            route: EMBEDDINGS,
        });
    }
    if path == MODELS {
        return Some(Dispatch::Models {
            anthropic_shape: false,
            route: MODELS,
            target: ModelTarget::List,
        });
    }
    if let Some(rest) = path.strip_prefix("/v1/models/") {
        let target = match single_segment(rest) {
            Some(id) => ModelTarget::One(id),
            None => ModelTarget::Bad,
        };
        return Some(Dispatch::Models {
            anthropic_shape: false,
            route: MODELS,
            target,
        });
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_table_is_exact() {
        assert_eq!(
            route("POST", CHAT),
            Some(Dispatch::Forward {
                family: ProtocolFamily::Openai,
                capability: Capability::TextChat,
                route: CHAT,
            })
        );
        assert_eq!(
            route("POST", EMBEDDINGS),
            Some(Dispatch::Forward {
                family: ProtocolFamily::Openai,
                capability: Capability::TextEmbeddings,
                route: EMBEDDINGS,
            })
        );
        assert_eq!(route("GET", CHAT), None);
        assert_eq!(route("GET", EMBEDDINGS), None);
        assert_eq!(route("POST", "/v1/completions"), None);
        assert_eq!(route("POST", "/v1/responses"), None);
        assert_eq!(route("GET", "/v1/models-extra"), None);
        assert_eq!(
            route("GET", MODELS),
            Some(Dispatch::Models {
                anthropic_shape: false,
                route: MODELS,
                target: ModelTarget::List,
            })
        );
        assert_eq!(
            route("GET", "/v1/models/fixture-model"),
            Some(Dispatch::Models {
                anthropic_shape: false,
                route: MODELS,
                target: ModelTarget::One("fixture-model".into()),
            })
        );
        assert_eq!(
            route("GET", "/v1/models/a/b"),
            Some(Dispatch::Models {
                anthropic_shape: false,
                route: MODELS,
                target: ModelTarget::Bad,
            })
        );
    }
}
