//! Anthropic-family adapter. Messages and count_tokens are pass-through.

mod forward;

pub use forward::{count_tokens_path, messages_path, AnthropicAdapter, API_KEY, VERSION};

pub fn touch() {
    let _ = std::any::type_name::<AnthropicAdapter>();
}
