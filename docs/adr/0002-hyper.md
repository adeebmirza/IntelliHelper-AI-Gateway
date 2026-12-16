# ADR 0002: Use hyper for the data plane

Status: Accepted

Date: 2026-12-16

## Context

The data plane is a fixed set of routes and a body that must stay bytes. A framework extractor that buffers JSON, or a proxy runtime we would then fight, spends the latency budget before the upstream is called.

## Decision

`ih-gateway` uses hyper 1.x with a hand-rolled exact-match router, `hyper-util` as the upstream client, and rustls for TLS. The router is a match on method and path. The body stays `Bytes`. Admin routes, when they exist, use the same hyper server. The release profile is `opt-level = 3`, `lto = "thin"`, `codegen-units = 1`, and `panic = "unwind"`. Phase 0 uses the system allocator. `ih-gateway` does not depend on `reqwest`, `async-openai`, or an Anthropic SDK.

## Rejected

- axum. Route matching is cheap, but the extractor model buffers and fully deserializes JSON, and copied tower layers are how a later patch buffers a stream.
- Pingora. It brings a proxy runtime and a filter pipeline for features this gateway is not building.
- reqwest on the gateway. The upstream client is hyper-util.

## Consequences

Accept-loop timeouts, header limits, and graceful shutdown are application code and are tested with the server. Phase 1 adds those. The hot path does not parse a request into `serde_json::Value`.
