//! OpenAI-family adapter. Chat completions are forwarded on HTTP/1.1.

mod forward;

pub use forward::{bearer, chat_completions_path, OpenAiAdapter, AUTHORIZATION};

pub fn touch() {
    let _ = std::any::type_name::<OpenAiAdapter>();
}
