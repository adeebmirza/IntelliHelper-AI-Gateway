//! OpenAI-family adapter. Chat completions are forwarded on HTTP/1.1.

mod forward;
mod routes;

pub use forward::{bearer, chat_completions_path, OpenAiAdapter, AUTHORIZATION};
pub use routes::{route, CHAT, EMBEDDINGS, MODELS};
