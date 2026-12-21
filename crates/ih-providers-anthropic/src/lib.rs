//! Anthropic-family adapter. Messages and count_tokens are pass-through.

mod forward;
mod routes;

pub use forward::{count_tokens_path, messages_path, AnthropicAdapter, API_KEY, VERSION};
pub use routes::{route, COUNT_TOKENS_PATH, MESSAGES, MODELS};
