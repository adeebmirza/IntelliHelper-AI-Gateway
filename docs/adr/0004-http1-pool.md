# ADR 0004: The v1 upstream pool is HTTP/1.1

Status: Accepted

Date: 2026-12-16

## Context

Phase 1 slipped HTTP/2 so the latency gate could land on the HTTP/1.1 pool. Phase 4 owns routing, retries, and the breaker. The design says this phase includes HTTP/2 or documents HTTP/1.1 as the v1 pool.

## Decision

The v1 data-plane pool speaks HTTP/1.1 only. One pool per deployment dials `pinned_addr` and does not resolve DNS. `Host` is the credential `server_name`. There is no `:authority` and no ALPN upgrade in this pool.

HTTP/2 is a later pool, with its own stream cap, not a silent change inside the retry path.

## Consequences

Retries, fallback, and the commit point are defined on the HTTP/1.1 status line. The Phase 1 overhead budget is not re-measured under TLS or HTTP/2.
