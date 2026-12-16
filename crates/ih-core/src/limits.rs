//! Data-plane limits from the hot-path design. Phase 1 enforces the ones the
//! chat route can hit. Rate-limit leases are a later phase.

use std::time::Duration;

/// Chat and messages request body cap.
pub const CHAT_BODY_MAX: usize = 2 * 1024 * 1024;

/// Embeddings cap. The route arrives in Phase 3; the number is fixed here.
pub const EMBEDDINGS_BODY_MAX: usize = 8 * 1024 * 1024;

/// Maximum buffered request headers.
pub const MAX_HEADER_BYTES: usize = 16 * 1024;

/// Slowloris cap for reading request headers.
pub const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);

/// Past this many in-flight requests the process returns 503.
pub const MAX_INFLIGHT: usize = 4_000;

/// If the client stops reading, stop reading upstream once this much is buffered.
pub const CLIENT_BUFFER_BYTES: usize = 64 * 1024;

pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
pub const TTFB_TIMEOUT: Duration = Duration::from_secs(30);
pub const INTER_CHUNK_IDLE: Duration = Duration::from_secs(60);
pub const TOTAL_DEADLINE: Duration = Duration::from_secs(600);
pub const POOL_IDLE_PER_DEPLOYMENT: usize = 32;
pub const POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(90);

/// v1 pool. See `docs/adr/0004-http1-pool.md`. HTTP/2 is not in this pool.
pub const UPSTREAM_HTTP: &str = "http/1.1";

/// Retryable upstream error bodies are buffered only up to this size.
pub const ERROR_BODY_MAX: usize = 256 * 1024;

/// In-flight upstream requests per deployment, per process.
pub const DEPLOYMENT_INFLIGHT: u32 = 256;
