//! Provider adapter. `prepare` adds auth and the upstream path.
//! It does not reinterpret JSON and it does not choose a different address
//! than the pin the kernel already set.

use std::net::SocketAddr;
use std::time::{Duration, Instant};

pub use bytes::Bytes;
pub use http::{HeaderMap, HeaderValue, Method};

use crate::Capability;

/// Design name for the count-tokens capability.
/// The snapshot catalog spells it [`Capability::TextCountTokens`]
/// because the wire string is `text.count_tokens`.
pub const COUNT_TOKENS: Capability = Capability::TextCountTokens;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProtocolFamily {
    Openai,
    Anthropic,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProviderKind {
    Openai,
    Anthropic,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProviderError {
    Unsupported,
    Header,
}

pub struct Timeouts {
    pub connect: Duration,
    pub headers: Duration,
    pub idle: Duration,
    pub total_deadline: Instant,
}

/// Built by the kernel from the snapshot pin. `prepare` may replace
/// `headers`, `path_and_query`, and `body`. It must not replace `pinned`
/// or `server_name`.
pub struct PreparedCall {
    pub method: Method,
    pub path_and_query: String,
    pub server_name: String,
    pub pinned: SocketAddr,
    pub headers: HeaderMap,
    pub body: Bytes,
    pub content_length: u64,
    pub timeouts: Timeouts,
    pub family: ProtocolFamily,
    pub capability: Capability,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UsageSource {
    Provider,
    Estimated,
}

/// Token columns stay dedicated so a later adapter can fill images or pages
/// without changing the Phase 7 COPY list. Phase 2 does not meter.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub images: u64,
    pub pixels: u64,
    pub seconds: u64,
    pub pages: u64,
    pub characters: u64,
    pub source: UsageSource,
}

pub trait UsageParser: Send {
    fn observe(&mut self, chunk: &[u8]);
    fn usage(&self) -> Usage;
}

pub struct EmptyUsage;

impl UsageParser for EmptyUsage {
    fn observe(&mut self, _chunk: &[u8]) {}

    fn usage(&self) -> Usage {
        Usage {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            images: 0,
            pixels: 0,
            seconds: 0,
            pages: 0,
            characters: 0,
            source: UsageSource::Estimated,
        }
    }
}

pub trait ProviderAdapter: Send + Sync {
    fn id(&self) -> ProviderKind;
    fn family(&self) -> ProtocolFamily;
    fn capabilities(&self) -> &'static [Capability];

    /// Adds provider auth and the upstream path.
    fn prepare(&self, call: &mut PreparedCall) -> Result<(), ProviderError>;

    /// Parse usage without taking the bytes the client still needs.
    /// Phase 2 does not call this on the request path.
    fn usage_parser(&self) -> Box<dyn UsageParser>;
}
