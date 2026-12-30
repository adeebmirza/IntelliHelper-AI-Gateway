//! Snapshot types and shared policy types.
//!
//! This crate does not depend on hyper. The data-plane server lives in `ih-gateway`.

mod allowlist;
mod api_error;
mod catalog;
mod dispatch;
mod envelope;
mod keys;
mod lease;
mod limits;
mod provider;
mod routing;
mod scan;
mod search;
mod secret;
mod snapshot_gen;
mod stream_usage;
mod usage;
mod vertex_route;

pub use allowlist::{client_address, Cidr, IpAllowlist, TrustedProxies};
pub use api_error::{
    anthropic_upstream_sse_error, gateway_not_ready, invalid_api_key, invalid_json, not_found,
    openai_upstream_sse_error, overloaded, rate_limited, request_too_large, route_error,
    shaped_error, shaped_rate_limited, unsupported_encoding, upstream_failed, wrong_type,
    ErrorBody, ErrorShape, RouteError,
};
pub use catalog::{
    all_models, model_access, render_anthropic_list, render_anthropic_model, render_openai_list,
    render_openai_model, visible_models, ModelAccess, OWNED_BY,
};
pub use dispatch::{single_segment, Dispatch, ModelTarget};
pub use envelope::{open_snapshot, seal_snapshot, SnapshotBlob};
pub use keys::{
    hashes_equal, key_id_b64, secret_hash_b64, AuthenticatedKey, KeyIndex, KeyIndexError,
};
pub use lease::{
    budget_exceeded_label, lease_size, lua_grant, period_day, period_month, tpm_estimate, Books,
    Charge, Deny, Dim, Engine, LimitHold, MemoryStore, ScopeKind, ScopeSpec, SeedRead, Store,
    StoreDown,
};
pub use limits::{
    CHAT_BODY_MAX, CLIENT_BUFFER_BYTES, CONNECT_TIMEOUT, DEPLOYMENT_INFLIGHT, EMBEDDINGS_BODY_MAX,
    ERROR_BODY_MAX, HEADER_READ_TIMEOUT, INTER_CHUNK_IDLE, MAX_HEADER_BYTES, MAX_INFLIGHT,
    POOL_IDLE_PER_DEPLOYMENT, POOL_IDLE_TIMEOUT, TOTAL_DEADLINE, TTFB_TIMEOUT, UPSTREAM_HTTP,
};
pub use provider::{
    Bytes, EmptyUsage, HeaderMap, HeaderValue, Method, PreparedCall, ProtocolFamily,
    ProviderAdapter, ProviderError, ProviderKind, Timeouts, Usage, UsageParser, UsageSource,
    COUNT_TOKENS,
};
pub use routing::{
    choose, classify_status, compile_routes, credential_family, find_route, find_route_in_projects,
    model_token, splice_model, start_another, status_line_commits, AttemptClass, Breaker,
    BreakerState, CompileError, CompiledRoute, CompiledTarget, Pick, TargetGate, MAX_ATTEMPTS,
};
pub use scan::{include_usage_edit, scan, splice_edits, Scan, ScanError};
pub use search::{
    build_search, join_route, normalize_search_response, parse_search_body, SearchBuildError,
    SearchCall, SearchQuery,
};
pub use secret::SecretString;
pub use snapshot_gen::*;
pub use stream_usage::StreamUsage;
pub use usage::{
    charge_micro_usd, cost_micro_usd, event_metrics_json, metrics_json, prefer_provider,
    ApplyError, MemoryUsage, Pipeline, PriceRates, RequestMeta, SpillFile, UsageRecord,
    BODY_QUEUE_BYTES, SPILL_CAP_BYTES, USAGE_CHANNEL,
};
pub use vertex_route::{
    vertex_chat_to_responses, vertex_embed_body, vertex_embed_path, vertex_embed_to_openai,
    vertex_is_muse, vertex_muse_path, vertex_responses_to_chat, vertex_upstream_model,
};
