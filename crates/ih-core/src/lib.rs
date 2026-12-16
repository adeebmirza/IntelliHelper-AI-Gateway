//! Snapshot types and shared policy types.
//!
//! This crate does not depend on hyper. The data-plane server lives in `ih-gateway`.

mod api_error;
mod dispatch;
mod limits;
mod provider;
mod scan;
mod secret;
mod snapshot_gen;

pub use api_error::{
    anthropic_upstream_sse_error, gateway_not_ready, invalid_api_key, invalid_json, not_found,
    openai_upstream_sse_error, overloaded, request_too_large, route_error, unsupported_encoding,
    upstream_failed, wrong_type, ErrorBody, RouteError,
};
pub use dispatch::{classify, Dispatch};
pub use limits::{
    CHAT_BODY_MAX, CLIENT_BUFFER_BYTES, CONNECT_TIMEOUT, EMBEDDINGS_BODY_MAX, HEADER_READ_TIMEOUT,
    INTER_CHUNK_IDLE, MAX_HEADER_BYTES, MAX_INFLIGHT, POOL_IDLE_PER_DEPLOYMENT, POOL_IDLE_TIMEOUT,
    TOTAL_DEADLINE, TTFB_TIMEOUT, UPSTREAM_HTTP,
};
pub use provider::{
    Bytes, EmptyUsage, HeaderMap, HeaderValue, Method, PreparedCall, ProtocolFamily,
    ProviderAdapter, ProviderError, ProviderKind, Timeouts, Usage, UsageParser, UsageSource,
    COUNT_TOKENS,
};
pub use scan::{scan, Scan, ScanError};
pub use secret::SecretString;
pub use snapshot_gen::*;
