//! The Anthropic-family paths this crate registers. `route` answers `None` for
//! a path that belongs to another crate.

use ih_core::{single_segment, Capability, Dispatch, ModelTarget, ProtocolFamily, COUNT_TOKENS};

pub const MESSAGES: &str = "/v1/messages";
pub const COUNT_TOKENS_PATH: &str = "/v1/messages/count_tokens";
pub const MODELS: &str = "/v1/models";

pub fn route(method: &str, path: &str) -> Option<Dispatch> {
    if method == "POST" && path == COUNT_TOKENS_PATH {
        return Some(Dispatch::Forward {
            family: ProtocolFamily::Anthropic,
            capability: COUNT_TOKENS,
            route: COUNT_TOKENS_PATH,
        });
    }
    if method == "POST" && path == MESSAGES {
        return Some(Dispatch::Forward {
            family: ProtocolFamily::Anthropic,
            capability: Capability::TextChat,
            route: MESSAGES,
        });
    }
    if path == MESSAGES || path.starts_with("/v1/messages/") {
        return Some(Dispatch::NotFound {
            family: ProtocolFamily::Anthropic,
        });
    }
    if path == MODELS {
        return Some(Dispatch::Models {
            anthropic_shape: true,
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
            anthropic_shape: true,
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
            route("POST", COUNT_TOKENS_PATH),
            Some(Dispatch::Forward {
                family: ProtocolFamily::Anthropic,
                capability: COUNT_TOKENS,
                route: COUNT_TOKENS_PATH,
            })
        );
        assert_eq!(
            route("POST", MESSAGES),
            Some(Dispatch::Forward {
                family: ProtocolFamily::Anthropic,
                capability: Capability::TextChat,
                route: MESSAGES,
            })
        );
        assert_eq!(
            route("GET", COUNT_TOKENS_PATH),
            Some(Dispatch::NotFound {
                family: ProtocolFamily::Anthropic,
            })
        );
        assert_eq!(
            route("GET", MESSAGES),
            Some(Dispatch::NotFound {
                family: ProtocolFamily::Anthropic,
            })
        );
        assert_eq!(
            route("POST", "/v1/messages/other"),
            Some(Dispatch::NotFound {
                family: ProtocolFamily::Anthropic,
            })
        );
        assert_eq!(route("POST", "/v1/chat/completions"), None);
        assert_eq!(
            route("GET", MODELS),
            Some(Dispatch::Models {
                anthropic_shape: true,
                route: MODELS,
                target: ModelTarget::List,
            })
        );
        assert_eq!(
            route("GET", "/v1/models/fixture-model"),
            Some(Dispatch::Models {
                anthropic_shape: true,
                route: MODELS,
                target: ModelTarget::One("fixture-model".into()),
            })
        );
    }
}
