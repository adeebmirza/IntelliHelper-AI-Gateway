# IntelliHelper AI Gateway — System Design

| Field | Value |
| --- | --- |
| Product | IntelliHelper AI Gateway |
| Document | Architecture and phased implementation plan |
| Author | IntelliHelper Gateway architecture |
| Date | 2026-12-16 |
| Status | Draft |
| Repository | `/Users/adeebmirza/Documents/OpenSource/intellihelper_gateway` |
| Repository state | Empty. Verified 2026-12-15: the directory exists, contains no files, and has no git history. Every path, type, and function in this document is a proposal. Nothing here describes code that already exists. |

## Overview

IntelliHelper is a self-hosted enterprise AI gateway. Applications send OpenAI-compatible and Anthropic-compatible text requests to one endpoint. The gateway authenticates a virtual key, applies project policy, routes to a provider credential the tenant never sees, streams the response, and meters usage. The first shippable product is text only. The kernel (authenticate, authorize a capability, meter, route, observe) is modality-agnostic so image generation, OCR, video, and audio are later adapters, not a rewrite.

The stack constraint and the latency constraint disagree if they are applied to the same process. A Python ASGI server on the token path adds an event-loop schedule, a GIL boundary, and a second HTTP parse. The design that keeps both constraints is a split plane:

- **Data plane (Rust).** The only process on the inference hot path. It terminates client HTTP, authenticates virtual keys from an in-memory snapshot, enforces policy, routes, streams upstream, and emits usage. OpenAI and Anthropic routes live here.
- **Control plane (Python FastAPI).** Organizations, teams, projects, memberships, RBAC, virtual keys, encrypted provider credentials, model catalog, routing policies, budgets, audit reads, and usage queries. This is the required Python top layer. It is not called on an inference request.
- **Console (React + TypeScript, Vite).** Talks only to the control plane.

Postgres is the source of truth. The control plane publishes a versioned, encrypted snapshot. The data plane hot-reloads that snapshot into an `arc-swap` slot. Redis is a fan-out bus and a lease counter for multi-node quotas. It is not on the request path. A missed Redis round trip never stalls a token.

Performance figures in this document are **engineering budgets we will measure**. The repository is empty, so none of them are results. Vendor numbers cited below are labeled as vendor claims and are not our measurements.

## Background and motivation

### Current state

There is no gateway, schema, or service in this repository. Operators who need the product today pick one of the systems in the market comparison. Each one is strong at something we should not pretend to out-ship in the first text GA, and each one misses at least one hard constraint of this product: Rust on the hot path, FastAPI as the management plane, a React console, OpenAI and Anthropic protocol compatibility, and an org/team/project model whose policy checks do not take a cache miss to Postgres or Redis.

### Pain this design exists to avoid

1. **Python on the token path.** LiteLLM's own architecture still authenticates from "Redis or memory, else Postgres" and runs the proxy on an ASGI loop ([Life of a Request](https://docs.litellm.ai/docs/proxy/architecture)). Their November 2026 [Better Benchmarks](https://docs.litellm.ai/blog/better-benchmarks) post is a vendor-run comparison of a **test branch** (`litellm_customer_proxy`, commit `5990e10f`), not the binary that ships. That run used 4 cores and 16 GiB, a single shot, and bodies of about 10k–50k tokens, not a 1 KiB passthrough. On it they report Rust p50 0.9 ms / p99 1.8 ms and Python p50 79.3 ms / p99 1,587.8 ms, with Rust peak memory **357 MiB** on that same feature-on run. Their [3 December 2026 town hall](https://docs.litellm.ai/blog/december-townhall-updates) says those numbers come from the test branch and that the fast path that ships measures about 6 ms p50 and 8.5 ms p99 under a heavier load. The July 2026 post's 21.8 MB peak is a lighter run and is not the footprint of the November configuration. None of these figures is our 1 KiB lab gate, and none is a result we have measured. They are still the right evidence to refuse Python on the token path: even the shipping Rust path is a partial migration, and the Python numbers are one to two orders of magnitude off a 5 ms p99 budget.
2. **A cache miss that becomes a synchronous database read.** The same LiteLLM document says a virtual key that is not in cache is looked up in the database on the request. One cold key, or a flushed Redis, puts Postgres latency into token time.
3. **Redis on every request.** Portkey's hybrid data plane is the right split (gateway in the VPC, management elsewhere, local cache, no control-plane RPC per call). Their 2026 architecture page still lists Redis as what the gateway reads for auth and config on every request. A Redis RTT inside a region is typically a few hundred microseconds when healthy and unbounded when it is not. See [Portkey hybrid architecture](https://docs.portkey.ai/docs/aigw/self-hosting/hybrid-deployments/architecture).
4. **Protocol translation as the default.** Translating an OpenAI chat body into an Anthropic Messages body on every call allocates, drops provider-specific fields, and breaks the moment either vendor adds a field. The fast path is byte-preserving forwarding inside one protocol family.
5. **Enterprise scope stuffed into the first binary.** Org charts, SSO, and a console do not belong in the process that is trying to clear a 1 ms overhead budget. They also should not be a single "phase 5 does all of enterprise" blob. The phase plan below keeps the hot path shippable before the console exists.

### What "competitive" means here

Competitive on the hot path means overhead in the same band as the Rust and Go gateways (sub-millisecond to low-single-digit milliseconds of added latency on a local mock, thousands of small requests per second per node) with a small idle footprint. Competitive as an enterprise product means virtual keys, RBAC, encrypted provider credentials, budgets, audit, and a console, which the open-source Portkey gateway does not include (provider keys travel with the client; see the market table). It does not mean matching LiteLLM's provider count, Bifrost's semantic cache, or OpenRouter's hosted routing network in the first GA.

## Goals and non-goals

### Goals

- Data-plane added overhead, streaming passthrough, excluding upstream model time, measured on localhost against a mock upstream that does no work, request body 1 KiB:
  - In-process: time from request headers complete to upstream request headers sent. Lab gate **p50 < 1 ms, p99 < 5 ms**.
  - Separately: time-to-first-byte added delay versus calling that same mock directly. Lab gate **p50 < 1 ms, p99 < 5 ms**.
- Phase 1 lab throughput, featureless passthrough, release build, 4 vCPU, 1 KiB JSON in and 1 KiB JSON out, 60 seconds: **5,000 successful non-stream requests/s**, success rate ≥ 99.9%, both overhead budgets still hold at that load.
- Phase 10 lab throughput, with 1,000 virtual keys, in-memory rate limits, and budgets, same hardware: **2,000 successful non-stream requests/s**, p99 in-process overhead still < 5 ms. The lower number is deliberate: Phase 1 is a splice plus a scan; Phase 10 does auth and policy.
- Concurrent streams: **1,000** at Phase 1 exit, **2,000** at Phase 10 exit. Mock sends one SSE chunk per second for 30 seconds. Client disconnect cancels the upstream. No connection leak. RSS growth < 150 MiB over idle at 1,000 streams.
- Idle RSS of the release data-plane process, 60 seconds after boot, empty snapshot: **< 40 MiB**.
- OpenAI chat completions (stream and non-stream), embeddings, and model list. Anthropic Messages (stream and non-stream) and token counting.
- Multi-tenant data model from the first migration, even when the first deployment is one organization.
- Text-only GA, with a capability enum and adapter trait already in the kernel.
- Every phase has a test bar. A phase is not done because the code exists. It is done when that bar passes.

### Non-goals (through Phase 12)

- Cross-family translation (OpenAI chat body rewritten as Anthropic Messages, or the reverse).
- `POST /v1/completions` (legacy completions).
- `POST /v1/responses` (OpenAI Responses API). Reserved, not implemented. Reason under API compatibility.
- Image, OCR, video, and audio providers. The trait and a 501 route land in Phase 12. Adapters are post-GA.
- Semantic cache, guardrails, prompt management, MCP gateway, batch API, files API.
- Multi-region active-active, sticky sessions, and a hosted multi-tenant SaaS. SaaS here means per-org snapshots and a data plane that cannot decrypt another tenant's provider secrets. That is a new design. It is not a billing page and it is not a phase inserted before the console. This plan stays a single-company self-host through Phase 12. The data model is still multi-tenant inside that one company (many teams and projects).
- SOC 2 certification. We will build the controls a later audit would ask for. We will not claim the certification.
- Claiming any latency or throughput number before the lab gate for that phase has been run and recorded.

### Deployment assumptions the budgets depend on

- Lab gate hardware is a dedicated 4 vCPU / 8 GiB Linux host, cores pinned, release build, client and mock on the same host, no TLS on the loopback measurement. TLS is a separate measurement in Phase 10 and is not allowed to be folded into the 1 ms number without saying so.
- CI runners are noisy. CI does not enforce the lab gate. CI enforces a smoke: 300 non-stream RPS for 15 seconds and in-process p99 < 15 ms. A regression into Python-scale overhead fails CI. The 1 ms / 5 ms numbers fail only the lab gate.
- These budgets are for a **1 KiB** body. Phase 10 also publishes a curve at 100 KiB and 1 MiB and does not silently move the 1 KiB gate.

## Market comparison

Numbers in this table are not ours. Where a vendor published the number, it is marked **vendor claim**. Where a third party published it, it is marked **secondary**. Conflicting numbers are both shown rather than averaged.

| System | What it actually is | What it does well | Why it is not this product | Latency evidence |
| --- | --- | --- | --- | --- |
| [LiteLLM proxy](https://docs.litellm.ai/docs/proxy/architecture) | Python ASGI proxy plus, from 2026, a Rust process that serves some routes and forwards the rest to Python. Postgres + Redis. | Broadest provider and enterprise surface: orgs, teams, projects, virtual keys, budgets, SSO. Componentized deploy (May 2026) splits gateway port 4000 from management port 4001, which is the right idea. Hierarchy `Organization > Team > Project > Key` matches what we need. | Python remains on the path for routes and callers the Rust process does not admit. The [7 December 2026 post](https://docs.litellm.ai/blog/rust-messages-native-gateway) says `/v1/messages` is Rust only for some callers: keys that hold a team, owner, organization, or project are still forwarded to Python. That is the key shape this product requires. A cache miss reads Postgres on the request. Their Rust path is a migration, not the architecture. | Vendor claim, [Better Benchmarks](https://docs.litellm.ai/blog/better-benchmarks) (2026-11-13): a **test branch** (`litellm_customer_proxy`, commit `5990e10f`), not the shipping gateway. 50 RPS, features on, 4 cores and **16 GiB**, single run, bodies about **10k–50k tokens** (not a 1 KiB passthrough): Rust p50 0.9 ms / p99 1.8 ms, Python p50 79.3 ms / p99 1,587.8 ms, Rust peak memory **357 MiB** on that same run. Portkey ran with none of those features. The [3 December 2026 town hall](https://docs.litellm.ai/blog/december-townhall-updates) says the fast path that ships measures about **6 ms p50 and 8.5 ms p99** under a heavier load. Vendor claim, [July 2026 Rust benchmarks](https://docs.litellm.ai/blog/rust-ai-gateway-benchmarks): p99 overhead about 0.7 ms and peak memory 21.8 MB on a **lighter** run. Do not read 21.8 MB next to the November feature-on latency. Do not treat 0.9 ms as the same measurement as our 1 KiB lab gate. The conclusion that survives is narrower and still binding: do not put Python on the token path. |
| [Maxim Bifrost](https://github.com/maximhq/bifrost) | Go gateway and embeddable Go SDK. Apache-2.0. Built-in UI. | Real hot-path engineering. Failover, load balancing, virtual keys, budgets, semantic cache, many providers. Single binary. | Go, not Rust, and no FastAPI control plane. Enterprise HA, audit, and OIDC/SCIM are product-gated per secondary comparisons. We will not rewrite the hot path in Go to chase their overhead number. | Vendor claim, [marketing page](https://www.getmaxim.ai/bifrost): added overhead < 200 µs, 5,000 req/s. Vendor claim, [benchmarks doc](https://www.getmaxim.ai/docs/bifrost/overview/benchmarks): overhead 59 µs (t3.medium) and 11 µs (t3.xlarge) **excluding JSON marshalling and the HTTP call**. Their repo `AGENTS.md` repeats ~11 µs at 5,000 RPS. That exclusion removes the work our budget includes (scan the body, write the upstream request). Not comparable to our 1 ms end-to-end overhead gate. LiteLLM's benchmark of Bifrost v2.3.0 at 50 RPS with features reports p50 1.2 ms / p99 4.2 ms (LiteLLM-run, not Bifrost-run). |
| [TensorZero](https://github.com/tensorzero/tensorzero) | Rust gateway, ClickHouse, GitOps `tensorzero.toml`, UI. | A clean "config file is the control plane" story. Observability and experimentation are first-class. The latency one-liner is backed by a benchmarks page, with a caveat. | Not an org/team/project virtual-key product. Config is a file the operator ships, not a console a team admin edits. ClickHouse is a heavier default footprint than we want for v1. | Vendor claim, README: "<1 ms p99 latency overhead at 10k+ QPS". The README line has no methodology. The [benchmarks page](http://tensorzero.com/docs/gateway/benchmarks) it points at reports p99 **0.94 ms** at **10,000 QPS** on a `c7i.xlarge` (4 vCPU, 8 GB), mock provider, same host, with **`observability.enabled = false`** (ClickHouse logging disabled). That is a vendor claim about a logging-off run, not a claim that the full product is under 1 ms while writing to ClickHouse. |
| [Portkey gateway](https://github.com/Portkey-AI/gateway) (open source) and [Prisma AIRS hybrid](https://docs.portkey.ai/docs/aigw/self-hosting/hybrid-deployments/architecture) | TypeScript gateway (Hono) on Node, Bun, or Workers. Enterprise product adds a management plane, MySQL, ClickHouse, Redis, dashboard. | Routing config model (fallback, retry, load balance) is the right shape. Hybrid deploy keeps prompts in the customer VPC and serves from a local cache if the control plane is down. | OSS gateway has no virtual keys and no stored settings: the client sends the provider key. Enterprise control plane is theirs, not a FastAPI service we own. Redis is on the request path for auth. Acquired by Palo Alto Networks; the open-source gateway's long-term scope is unclear. | Vendor claim, gateway README: "<1 ms latency" and "122 kb" footprint. 122 kb is a bundle-size claim, not RSS. Secondary, [Geekflare](https://geekflare.com/open-source/portkey-gateway/) (tested OSS 1.15.2, 2026-10-21): 36 MB idle, 2.8 ms median, 615 req/s at 32 clients. One machine, one author. Not a vendor claim. |
| [Cloudflare AI Gateway](https://developers.cloudflare.com/ai-gateway/) | Managed edge proxy. Not self-hostable. | Caching, fixed and sliding rate limits, retries, fallback, spend policies, per-request log and timeout headers (`cf-aig-*`). Zero ops. | Cannot run in the customer's VPC. Exact-match cache only helps repeated identical bodies. No self-hosted RBAC model to copy. Useful as a feature checklist, not an architecture. | No self-host overhead number to adopt. |
| [Helicone AI Gateway](https://github.com/Helicone/ai-gateway) | Rust router, plus the Helicone observability product (ClickHouse, historically Supabase). | Observability-first: sessions, cost, HQL. Rust proxy with latency-aware routing. Open source. | Observability product and gateway are coupled. Secondary reports in 2026 describe a Mintlify acquisition and maintenance mode ([Preloop comparison](https://preloop.ai/vs/helicone), [API7 comparison](https://api7.ai/litellm-vs-helicone)). We did not fetch a primary acquisition announcement. Do not bet a new gateway on a codebase whose own vendor is reported to be in maintenance. | No primary overhead number we are willing to repeat. |
| Kong AI Gateway | Lua plugins on Kong (OpenResty / NGINX). Many AI features are Enterprise. | Fits a shop that already runs Kong. Semantic cache, PII sanitization, token limits, MCP proxy exist as a product. | Lua on the request path, plugin-phase overhead, and a licensing wall around the features an enterprise buyer assumes are included. Wrong footprint and wrong language for this repo. | No number adopted. |
| Envoy AI Gateway, renamed Agent Router | Go control plane programming C++ Envoy via Gateway API CRDs. Apache-2.0. | Right answer for a Kubernetes platform team that already operates Envoy. OpenAI-compatible surface, fallbacks, token quotas, ext-proc. | Two processes and a Kubernetes control plane before the first request. Far from a lightweight self-host. We would be operating Envoy, not writing the gateway. | No number adopted. |
| [OpenRouter](https://openrouter.ai/llms.txt) | Hosted router. Not self-hostable. The product page states there is nothing to deploy. | Provider routing, fallbacks, price and reliability scoring, one key, text plus image, video, and audio. Pricing page lists a 5.5% platform fee on the Standard plan and budgets only above the free tier ([pricing](https://openrouter.ai/pricing)). | Product reference for routing quality and modality coverage. Not an architecture. We do not add a platform fee, and we do not host other tenants' traffic in v1. | Their routing blog reports end-to-end TTFT, which includes providers. Not gateway overhead. |

Honest gap at text GA: we will have two provider families, not 100. We will not have semantic cache, guardrails, or a hosted routing network. We should be ahead of LiteLLM-Python and the Portkey OSS gateway on overhead and on "provider keys never sit in the application", and in the same band as Bifrost and TensorZero on a local mock, with an enterprise control plane they either gate or do not have.

## Proposed design

### Planes

```mermaid
flowchart LR
  subgraph clients [Inference clients]
    APP[App or agent SDK]
  end
  subgraph console_box [Operators]
    UI[React console]
  end
  subgraph dp [Data plane]
    GW[ih-gateway Rust process]
    MEM[In-memory snapshot Arc]
    GW --- MEM
  end
  subgraph cp [Control plane]
    API[FastAPI]
    COMPILE[Snapshot compiler]
    API --- COMPILE
  end
  subgraph state [State]
    PG[(Postgres)]
    REDIS[(Redis pub/sub and leases)]
  end
  subgraph ups [Upstreams]
    OAI[OpenAI-compatible HTTPS]
    ANT[Anthropic-compatible HTTPS]
  end

  APP -->|inference only| GW
  UI -->|session cookie| API
  API --> PG
  COMPILE -->|encrypted snapshot| REDIS
  REDIS -->|notify| GW
  GW -->|"pull http://ih-control:8001/internal/snapshot"| API
  GW --> OAI
  GW --> ANT
  GW -->|async usage batch| PG
```

The console never calls the data plane. Inference clients never call FastAPI. The data plane never waits on FastAPI or Postgres to admit a request.

### Why the hot path is Rust and the control plane stays FastAPI

Inference is a byte pipeline with a small decision in front of it: hash a key, look up a struct that is already in memory, maybe rewrite one JSON field (`model`), write the bytes to a pooled connection. That work is tens to a few hundred microseconds if nobody schedules a Python coroutine or locks the GIL. CRUD, RBAC, SSO, and an OpenAPI document are the opposite workload: many routes, each rare, each easier to get wrong in the ways FastAPI and Pydantic already get right (validation, dependency injection, OpenAPI). Putting FastAPI on the management plane satisfies the stack constraint without putting it on the token path. The rejected alternatives are quantified below.

### Process and port map

| Process | Bind | Who may call it |
| --- | --- | --- |
| `ih-gateway` public | `0.0.0.0:8080` | Inference clients. Routes under `/v1/...` plus `GET /healthz`. |
| `ih-gateway` admin | `127.0.0.1:8081` | Local scrape and the compose healthcheck. `GET /metrics`, `GET /readyz`, `POST /admin/drain`. Not published through the public ingress. A shared bearer `IH_ADMIN_TOKEN` (32 CSPRNG bytes, compared with `subtle`) is required if the admin port is ever bound outside loopback. The process refuses to boot if this port is non-loopback and the token is unset. |
| `ih-control` public | `0.0.0.0:8000` | Console and automation. Serves `/api/v1/...` and the built console at `/` only. Does **not** serve `/internal`. |
| `ih-control` private | `0.0.0.0:8001` on the container interface. Compose publishes no host port. Not an ingress target and not served on port 8000. | `GET /internal/snapshot` only. The data plane pulls `http://ih-control:8001/internal/snapshot` with `IH_INTERNAL_TOKEN` (32 CSPRNG bytes, compared with `subtle`, redacted in every logger). |
| Postgres | `5432` | Control plane. On the data plane the usage task is the only writer. The lease task is a read-only reader of `usage_rollups`, and only when Redis has answered and the budget key is absent, then `SETNX`. When Redis is down the lease task does not open Postgres. The request task has no Postgres client. |
| Redis | `6379` | Control plane publisher. Data plane subscriber and lease task. `requirepass` and TLS (`rediss://`) in compose and in every documented deploy. No unauthenticated Redis. |

One public ingress, path-based, and it does not have a route to port 8001:

- `/v1/*` → data plane public port.
- everything else that the ingress serves → control plane public port 8000.

`/internal/*` is not on that ingress and is not registered on port 8000. The private listener binds `0.0.0.0:8001` inside the `ih-control` container so other containers on the compose network can dial it. Compose publishes no host port for 8001. `ih-control` and `ih-gateway` do not share a network namespace, so `127.0.0.1:8001` is the control container's own loopback and is the wrong address for the pull: a gateway dial of `127.0.0.1:8001` hits the gateway, not `ih-control`. The admin listener stays `127.0.0.1:8081` inside the gateway container, because that healthcheck runs in the gateway's namespace. A test asserts port 8000 has no `/internal/snapshot`.

Sticky sessions are not required. Any data-plane replica can serve any request. Client disconnect cancels the upstream; the next retry is a new request.

`IH_REPLICA_COUNT` is required on every data-plane process (default `1`). It is the autoscaler's **maximum**, not the number currently alive. Lease size divides by this value. If the configured count is higher than the real count, each node asks for a smaller lease and under-admits, which is safe. If it is lower, each node asks for a larger lease. While Redis is healthy the Lua script still stops grants at the configured limit, so the cluster does not admit a multiple of that limit. The cost of a too-low count is coarser grants and earlier 429s once the counter is exhausted. v1 does not run a membership protocol. A wrong value never puts Redis on the request path, and it never authorizes a replica to mint the full limit locally while Redis is down. That case is the matrix under Redis unavailable.

`IH_TRUSTED_PROXY_CIDRS` (comma-separated, default empty) is the only set of peers whose `X-Forwarded-For` is consulted. See Security. The header is stripped before any upstream hop. It is not on the forwarded-header allowlist.

### HTTP server choice

**Decision: hyper 1.x with a hand-rolled exact-match router, `hyper-util` as the upstream client, rustls for TLS. Not axum. Not Pingora. Not reqwest.**

| Option | What it costs on this workload | Decision |
| --- | --- | --- |
| axum on hyper | Route matching for fifteen static paths is noise (well under 1 µs). The cost is the extractor model. `Json<T>` buffers and fully deserializes. Tower layers copied from examples buffer bodies, add CORS that reads the body, or clone it into traces. A disciplined axum app can stream, but the framework's defaults are how a later patch quietly destroys the budget. The control plane already has a rich router (FastAPI). The data plane does not need a second one. | Reject for the data plane. |
| Pingora | Strong connection pool, HTTP/2, and load shedding for a CDN-shaped proxy. We would take a large runtime, a filter pipeline, and Cloudflare's release cadence in exchange for features (cache purge, generic L7 policy) we are not building. AI routing needs to read one JSON field and speak two SSE dialects. That is application code, not a Pingora filter. | Reject. |
| Raw hyper | The router is a `match` on `(Method, path)` for a fixed table. The body stays `Bytes`. There is no extractor trait that can buffer by accident. The binary does not link a second HTTP stack. Cost: we write accept-loop, timeouts, and graceful shutdown ourselves, and we test them. That code is small and it is on the critical path, so owning it is the point. | **Adopt.** |

Admin routes use the same hyper server on the admin bind. We do not mount axum "just for metrics".

Release profile for `ih-gateway`: `opt-level = 3`, `lto = "thin"`, `codegen-units = 1`. `panic = "unwind"` so operators get a backtrace. Allocator: the system allocator in Phase 1. Phase 10 compares mimalloc on the same lab gate and switches only if RSS or p99 improves by a measured margin. No allocator is declared a winner before that run.

### Repo layout

Monorepo. Rust workspace at the root. Python and the console are not Cargo members.

```
Cargo.toml                         # workspace
rust-toolchain.toml                # channel = "stable" as of 2026-12-15
crates/ih-gateway/                 # binary. accept loop, router, admin, metrics
crates/ih-core/                    # snapshot types, auth, policy, rate limit, router, usage event
crates/ih-providers-openai/        # OpenAI-family adapter
crates/ih-providers-anthropic/     # Anthropic-family adapter
crates/ih-providers-search/        # public search paths
crates/ih-modalities-reserved/     # 501 routes only. No image, OCR, or video adapter in Phases 0–12.
crates/ih-mock/                    # scripted upstream, tests only
crates/ih-load/                    # in-repo load generator used as a test gate
services/control/                  # FastAPI application
  pyproject.toml
  ih_control/
    main.py
    api/
    auth/
    db/
    crypto/
    snapshot/
apps/console/                      # Vite + React + TypeScript
contracts/snapshot.schema.json     # canonical snapshot schema
contracts/control.openapi.yaml     # generated from FastAPI, checked in
contracts/fixtures/                # golden SSE and error bodies
deploy/compose.yaml
deploy/prices.seed.json            # placeholder micro-USD, source "seed", not vendor list prices
deploy/load/
docs/adr/
docs/threat-model.md
docs/runbooks/credentials.md
.github/workflows/ci.yml
```

Crate graph: `ih-gateway` depends on `ih-core`, the provider crates, and `ih-modalities-reserved`. The chat provider crates depend on `ih-core` only. `ih-providers-search` names the public search paths and has no dependencies. `ih-core` does not depend on hyper. The architecture test is an allowlist of crates that may register routes: `ih-gateway` (health and admin only), `ih-providers-openai`, `ih-providers-anthropic`, `ih-providers-search`, `ih-modalities-reserved`. It also denies `async-openai`, `anthropic-sdk`, and `reqwest` anywhere in `ih-gateway`'s dependency tree. `ih-core` is allowed to name modalities in the `Capability` enum. The test does not grep for `ocr` or `image`.

### Shared snapshot schema

`contracts/snapshot.schema.json` is the only hand-written definition of the snapshot. Nothing else is allowed to invent fields.

- Rust: `typify` in `crates/ih-core/build.rs` generates `crates/ih-core/src/snapshot_gen.rs`. The file is gitignored; CI regenerates it.
- Python: `datamodel-code-generator` writes `services/control/ih_control/snapshot/models.py`, also generated in CI and not edited by hand.
- A fixture `contracts/fixtures/snapshot/minimal.json` must validate under JSON Schema, deserialize in Rust, and deserialize in Python. The CI job `schema-drift` fails if generated output changes without the schema changing, and fails if either language rejects the fixture.

Do not keep a parallel set of pydantic models and serde structs maintained by eye.

### Snapshot contents and distribution

The snapshot is a compiled, immutable document. Postgres is the revision source. Redis is a cache of the latest blob plus a pub/sub hint. A replica applies a blob only when its revision is **strictly greater** than the revision it has already applied.

```mermaid
sequenceDiagram
  participant Op as Operator
  participant API as FastAPI worker
  participant PG as Postgres
  participant L as Compiler leader
  participant R as Redis
  participant GW as ih-gateway

  Op->>API: mutate key or policy
  API->>PG: commit row and bump desired_revision
  Note over API: this worker does not compile
  L->>PG: advisory lock, read desired_revision, read committed rows
  L->>L: unwrap credentials, compile JSON, encrypt
  L->>R: Lua SET only if new revision is greater
  R-->>GW: notify
  L->>PG: record published_revision
  GW->>GW: decrypt, validate, ArcSwap if revision is greater
  Note over GW: in-flight requests keep the previous Arc
```

**One compiler leader.** Any number of uvicorn workers may serve `/api/v1`. Only the worker that holds the Postgres session advisory lock `ih_snapshot_compiler` compiles. The others do not. The leader waits 200 ms of quiet so a burst of edits becomes one compile, then reads `desired_revision` and the committed rows **from Postgres**, not from the memory of the request that committed. A credential delete skips that wait and compiles on the next leader wake. Other edits keep the 200 ms wait. If `desired_revision` moves while a compile is in flight, that output is discarded and the leader compiles again. It never publishes the revision it started with after a higher one exists.

`desired_revision` lives in a one-row table and is incremented in the **same transaction** as the mutation. A crash after commit and before Redis `SET` leaves `desired_revision` ahead of the published blob. The leader's reconciler, on start and every 2 seconds, republishes whenever `desired_revision > published_revision`. No further user write is required.

Redis publish is a Lua compare-and-swap, not a bare `SET`:

```lua
-- KEYS[1] = ih:snapshot:current
-- KEYS[2] = ih:snapshot:revision
-- ARGV[1] = revision integer
-- ARGV[2] = encrypted blob
local cur = tonumber(redis.call('GET', KEYS[2]) or '0')
local new = tonumber(ARGV[1])
if new > cur then
  redis.call('SET', KEYS[1], ARGV[2])
  redis.call('SET', KEYS[2], ARGV[1])
  redis.call('PUBLISH', 'ih:snapshot:notify', ARGV[1])
  return 1
end
return 0
```

A stale compile of revision N that finishes after N+1 gets `0` from this script and does not replace the blob. The leader then compiles N+1. An operator or an attacker who can `SET` Redis still cannot move a replica backward: the data plane ignores a revision less than or equal to the one it has applied, and on boot it takes the **maximum** authentic revision among the private control-plane pull, Redis, and the last-known-good file. AES-GCM stops a forged higher revision. It does not, by itself, stop a replay of an older authentic blob; the monotonic check does.

On boot, and every 2 seconds in the background, the data plane pulls `GET http://ih-control:8001/internal/snapshot` (timeout 500 ms, `IH_INTERNAL_TOKEN`). It does not dial `127.0.0.1:8001`. That pull is served from the last blob the leader successfully published, and the leader republishes from Postgres before answering if `desired_revision` is ahead. The request path never awaits this task. A failed pull keeps the last good snapshot.

If the major schema version is newer than the binary understands, the data plane refuses the blob, increments `ih_snapshot_rejected_total`, and keeps serving the previous snapshot. A refused boot with no previous snapshot exits non-zero so the orchestrator does not send traffic to an open proxy. `GET /readyz` is 200 only when a snapshot of a known major is loaded. The exception is `IH_BENCH_OPEN=1` on a loopback bind, which builds a synthetic snapshot from `IH_UPSTREAM_*` and is then ready. A non-loopback bind with `IH_BENCH_OPEN` refuses to boot. `GET /healthz` means the process is up and says nothing about the snapshot.

A cross-family route (an OpenAI public model whose targets include an Anthropic deployment, or the reverse) **fails the compile**. The leader does not publish. The previous snapshot stays. There is no "drop the bad target and continue".

#### Snapshot key schedule

Both planes share one secret, `IH_MASTER_KEY`, 32 bytes, base64 in a mode-0600 file. There is no second stored KEK. One HKDF schedule, used everywhere this document says "snapshot key". The earlier formula that put `major_version` in `info`, and the diagram that derived a snapshot key as `HKDF(KEK, "ih-snapshot-v1")` without naming salt and info, are deleted.

```text
snapshot_cek = HKDF-SHA256(
  ikm  = IH_MASTER_KEY,          // 32 raw bytes
  salt = UTF-8 "ih-snapshot-v1",
  info = UTF-8 "snapshot-cek-v1",
  len  = 32
)
```

Wire format of the Redis value and of the last-known-good file:

```text
magic          u32 BE = 0x49485331   // "IHS1"
schema_major   u16 BE
schema_minor   u16 BE
revision       u64 BE
nonce          12 bytes
ciphertext     JSON
tag            16 bytes
```

AAD is the 12-byte prefix `schema_major || schema_minor || revision`, all big-endian. A blob cannot be decrypted under a different revision or schema version. Cipher is AES-256-GCM. Nonce is random per publish.

The JSON **inside** the blob contains provider secrets in plaintext. The control plane unwraps per-credential DEKs at compile time. The data plane decrypts this one blob and does not implement a second unwrap. "Reject plaintext" in Phase 10 applies to the Redis bytes, the on-disk blob, logs, panic messages, `Debug` output, and admin HTTP bodies. Core dumps are disabled rather than scrubbed (Credential operations). It does not apply to the decrypted JSON in memory.

**Blast radius.** Every data-plane replica holds every provider secret in the snapshot in process memory, for every org in this deployment. That is acceptable for the single-company self-host this plan ships. It is not a step away from multi-tenant SaaS. See Open questions.

Credential rows in Postgres use a different key and a fixed-width UUID AAD. UUID values are 16 raw bytes, big-endian, not hyphenated strings. AAD is `credential_id (16) || org_id (16)`, 32 bytes, no length prefix.

```text
wrap_key = HKDF-SHA256(
  ikm  = IH_MASTER_KEY,
  salt = UTF-8 "ih-credential-v1",
  info = UTF-8 "dek-wrap-v1",
  len  = 32
)
dek = 32 CSPRNG bytes
dek_wrapped = AES-256-GCM(wrap_key, dek, aad = credential_id || org_id)
secret_ct   = AES-256-GCM(dek, provider_secret_utf8, aad = credential_id || org_id)
```

Rotating `IH_MASTER_KEY` rewraps DEKs. It does not re-encrypt each provider secret. The snapshot key changes with the master key, so replicas must have the new key before the next publish. Runbook: install the new key as `IH_MASTER_KEY_NEXT`, accept either key for unwrap, publish once, drop the old key.

Target sizes, to be confirmed in Phase 6: 10,000 keys compile to under 15 MiB of JSON and under 1 second of Python compile time; decrypt plus `ArcSwap` on the data plane completes in under 50 ms on a background task. v1 tested bound is 50,000 keys in **one** snapshot. Sharding per org is a different design (see Open questions), not a v1 follow-up.

#### Snapshot JSON, field by field

`contracts/snapshot.schema.json` is this object and nothing else. Codegen reads the file. This section is the review copy. Integers are JSON numbers. Identifiers are hyphenated UUID strings except `key_id_b64`, which is standard base64 of 16 raw bytes, and `secret_hash_b64`, which is standard base64 of 32 raw bytes. Times are RFC 3339 UTC.

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `schema_major` | int | yes | `1` for this document. |
| `schema_minor` | int | yes | `0`. Readers accept a higher minor and ignore unknown keys. |
| `revision` | int | yes | Matches `desired_revision` that was compiled. Strictly increasing. |
| `compiled_at` | string | yes | UTC timestamp. |
| `organizations` | array | yes | One element per org in this deployment. |
| `organizations[].id` | uuid | yes | |
| `organizations[].request_body_retention` | `"off"` or `"redacted"` | yes | Effective mode is `off` unless object storage is configured. |
| `teams` | array | yes | |
| `teams[].id`, `teams[].org_id` | uuid | yes | |
| `projects` | array | yes | |
| `projects[].id`, `org_id`, `team_id` | uuid | yes | `team_id` is never null. |
| `projects[].environment` | `"production"` or `"development"` | yes | The only environment. Key prefix is derived from this. |
| `projects[].ip_allowlist` | array of CIDR strings | yes | Empty means allow all. Enforced when non-empty. |
| `keys` | array | yes | Inference keys only. Admin keys are not in the snapshot. |
| `keys[].key_id_b64` | string | yes | 16 CSPRNG bytes. Not a UUIDv7. |
| `keys[].org_id`, `team_id`, `project_id` | uuid | yes | Must match the project row. Compile fails otherwise. |
| `keys[].prefix` | `"ihk_live_"` or `"ihk_test_"` | yes | Derived from `projects[].environment`. Compile fails on disagreement. |
| `keys[].secret_hash_b64` | string | yes | SHA-256 of the 32-byte secret. |
| `keys[].model_allowlist` | array of strings or null | yes | Null means every route on the project. |
| `keys[].expires_at` | string or null | yes | |
| `credentials` | array | yes | **Plaintext secrets after decrypt of the blob.** |
| `credentials[].id`, `org_id` | uuid | yes | |
| `credentials[].provider` | enum below | yes | `openai`, `anthropic`, `openai_compatible`, `anthropic_compatible`. |
| `credentials[].base_url` | string | yes | Scheme, host, port, path only. No userinfo, query, or fragment. |
| `credentials[].server_name` | string | yes | Hostname for rustls. Not an IP. |
| `credentials[].pinned_addr` | string | yes | `ip:port` the pool dials. No client DNS. |
| `credentials[].secret` | string | yes | Provider API key, plaintext inside the encrypted blob only. |
| `credentials[].anthropic_version_default` | string or null | yes | Used when the client omits `anthropic-version`. |
| `deployments` | array | yes | |
| `deployments[].id`, `org_id`, `credential_id` | uuid | yes | |
| `deployments[].provider_model` | string | yes | Upstream model id. |
| `deployments[].capability` | capability enum | yes | |
| `deployments[].family` | `"openai"` or `"anthropic"` | yes | Must match the credential's provider family. |
| `routes` | array | yes | |
| `routes[].project_id` | uuid | yes | |
| `routes[].public_model` | string | yes | What the client sends as `model`. |
| `routes[].capability` | capability enum | yes | |
| `routes[].strategy` | `"priority"` or `"weighted"` | yes | |
| `routes[].max_attempts` | int | yes | 1 to 3. |
| `routes[].per_try_timeout_ms`, `total_timeout_ms` | int | yes | |
| `routes[].targets` | array | yes | All targets must share `routes[].family`, implied by the deployments. Compile fails closed if they do not. |
| `routes[].targets[].position` | int | yes | 0 to 7. |
| `routes[].targets[].deployment_id` | uuid | yes | |
| `routes[].targets[].weight` | int | yes | 0 to 1000. Ignored for `priority` except as a tie break. |
| `limits` | array | yes | One object per scope that has a policy. |
| `limits[].scope_type` | `org`, `team`, `project`, `key` | yes | |
| `limits[].scope_id` | string | yes | UUID for org, team, and project. Standard base64 of 16 bytes when `scope_type` is `key`. |
| `limits[].rpm`, `tpm`, `max_concurrent` | int or null | yes | Null means no cap on that dimension. |
| `limits[].budget_day_micro_usd`, `budget_month_micro_usd` | int or null | yes | Integer micro-USD. Null means no cap. Periods are UTC. |
| `prices` | array | yes | |
| `prices[].provider`, `provider_model`, `capability` | string | yes | |
| `prices[].input_micro_usd_per_mtok` and the three siblings `output_`, `cache_read_`, `cache_write_` | int or null | yes | Integer micro-USD per million tokens. |

Capability strings: `text.chat`, `text.completions`, `text.embeddings`, `text.count_tokens`, `image.generate`, `image.edit`, `video.generate`, `vision.ocr`, `audio.transcribe`, `audio.speech`. Only `text.chat`, `text.embeddings`, and `text.count_tokens` have adapters in Phases 0–12. A route whose capability has no adapter fails compile unless the route is one of the reserved 501 paths, which are not snapshot routes. They are compiled into the binary.

### Hot path

`POST /v1/chat/completions`, streaming. Non-stream uses the same admit path. A 200 response body is forwarded as it arrives. Only a retryable error body is buffered, and only up to 256 KiB, and only until the attempt is either retried or committed. See Retries.

```mermaid
sequenceDiagram
  participant C as Client
  participant G as ih-gateway
  participant M as In-memory snapshot
  participant U as Upstream pool

  C->>G: request headers complete
  G->>G: read body up to cap, scan model and stream
  G->>M: key id lookup, constant-time secret check
  M-->>G: project, allow-list, policy, deployment
  G->>G: local token bucket and budget lease
  G->>G: pick deployment, rewrite model field only if needed
  G->>U: write upstream headers from pool
  Note over G,U: overhead clock stops here for the header budget
  U-->>G: response headers
  G-->>C: response headers
  loop chunks
    U-->>G: bytes
    G-->>C: bytes
    G->>G: tee a usage parser, do not buffer the stream
  end
  G->>G: try_send usage event, never await the database
```

Steps, in order, and what they may not do:

1. **Accept.** Hyper connection. Header read timeout 10 s (slowloris). Max header size 16 KiB. The only request headers forwarded upstream are one allowlist: `content-type`, `accept`, `anthropic-version`, `anthropic-beta`. Everything else is dropped, including `authorization`, `x-api-key`, `cookie`, `x-forwarded-for`, hop-by-hop headers, `anthropic-user-profile-id`, and every other `anthropic-*` name. `anthropic-user-profile-id` is dropped because it is not on the allowlist. A header is added to the allowlist only when a test names it. `authorization` and `x-api-key` are consumed for the virtual key and never forwarded. `content-encoding` other than absent or `identity` is 415. The gateway sets `accept-encoding: identity` on the upstream request.
2. **Body.** Default cap 2 MiB for chat and messages, 8 MiB for embeddings. Exceeding the cap is 413 and the upstream is not called. The original bytes are retained and forwarded. A slice scan, not a DOM, extracts routing keys (see below).
3. **Identity.** Virtual key format under Security. Lookup is a `HashMap` hit on `key_id` inside the current `Arc<Snapshot>`. No Redis, no Postgres. Unknown key is 401. Revoked or expired is 401. The compare of the secret hash uses the `subtle` crate.
4. **Policy.** Model allow-list, capability, environment, rate limit, budget. All in memory. A deny returns the error schema of the route family and does not call upstream.
5. **Route.** Same-family deployments only. Weighted or priority, as the policy says. Circuit breaker state is local.
6. **Upstream.** Pooled connection. Prefer HTTP/2 via ALPN; fall back to HTTP/1.1. Write headers. This is the end of the "headers complete → upstream headers sent" clock.
7. **Splice.** Stream bytes to the client as they arrive. A small state machine on the side parses usage. It must not hold the stream to reassemble the full body.
8. **Finish.** `try_send` on a bounded channel. If the channel is full, increment `ih_usage_dropped_total` and move on. The client response does not wait.

#### Body scan

Phase 1 already pays for the scan, even though there is only one upstream, so the lab gate includes the cost production will pay. Do not deserialize the document. `#[serde(flatten)]` into a `HashMap<&str, &RawValue>` does not compile against a borrowed request buffer and would allocate the message body. That type is not the design.

```rust
// crates/ih-core/src/scan.rs
// All borrows point into the request buffer. Nothing here owns the message text.
pub struct Scan<'a> {
    pub model: Option<&'a str>,
    pub stream: Option<bool>,
    pub max_tokens: Option<u64>,
    pub max_completion_tokens: Option<u64>,
    /// Byte range of the JSON value token for `model`, including quotes.
    pub model_span: Option<std::ops::Range<usize>>,
    /// True when `stream_options` is present. `include_usage` span is the
    /// value token if that key is present inside it.
    pub include_usage: Option<bool>,
    pub include_usage_span: Option<std::ops::Range<usize>>,
}
```

The parser walks the top-level object with a slice scanner. It records the four fields above and the byte spans it needs to splice. Nested values (`messages`, `tools`, anything else) are skipped by scanning strings, objects, and arrays. Their contents are not allocated. Duplicate keys: the last occurrence wins for routing, and the original bytes are still what we forward. Absent fields and JSON `null` are treated as absent. A field that is present with the wrong JSON type (`max_tokens` as a string, `stream` as an object), or a body that is not a single JSON object, is **400** in the route family's error shape. We do not forward a body we could not scan: routing would then be a guess. We also do not decompress. `Content-Encoding` other than identity is 415, before the scan.

Forwarding uses the original `Bytes`. When `provider_model` differs from the public model, or when `stream: true` and `include_usage` is not already true, we splice those spans and **always** rebuild the affected tokens. There is no same-length fast path. Length is the encoded JSON text, and a same-length check on the raw string is wrong once a character needs escaping. After any splice, `Content-Length` is recomputed from the buffer that will be written. Unknown fields stay byte-identical because we never re-serialize them.

Output-token estimate for TPM uses `max_completion_tokens` if it is present, otherwise `max_tokens`, otherwise 256. Clients that send only `max_completion_tokens` must not fall through to 256.

The 1 KiB gate is the contract. A 1 MiB body is an O(n) scan and may exceed 1 ms. That is acceptable and is reported on the Phase 10 curve, not hidden. The Phase 1 allocation test points at this scanner: a 100 KB string inside `messages` must not be allocated. Assert with a counting allocator that `scan()` of that body allocates less than 8 KiB, and that `model` points inside the input buffer.

#### Pass-through policy

- Request and response bodies are forwarded, not translated, inside a protocol family.
- Metering reads a **normalized usage** struct filled by a family-specific parser. The client does not see that struct unless the provider already sent usage.
- We do not strip provider-specific response fields.
- We do not add a gateway wrapper around a successful provider body.

OpenAI streaming usage: if the client set `stream: true` and did not set `stream_options.include_usage`, the gateway splices `include_usage: true` into the upstream request only and recomputes `Content-Length`. The extra usage chunk is forwarded to the client, which matches OpenAI's documented behavior and gives us a token count. OpenAI's reference states that `include_usage` adds a final chunk before `data: [DONE]`, that earlier chunks carry `usage: null`, and that an interrupted stream may never send the chunk ([streaming events](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events/)). If the chunk never arrives, we meter the pre-charge reservation and set `usage_source = "estimated"`.

Anthropic streaming usage is already in the protocol: `message_start.message.usage` carries input tokens, and `message_delta.usage` carries cumulative output tokens ([streaming docs](https://docs.claude.com/en/docs/build-with-claude/streaming)). The parser reads those two events and does not modify them.

#### Connection pool, timeouts, backpressure

| Knob | Value | Notes |
| --- | --- | --- |
| Upstream protocol | HTTP/2 when ALPN agrees, else HTTP/1.1 | One pool per `(deployment_id, pinned SocketAddr, protocol)`. The pool dials `pinned_addr` and sets rustls `ServerName` to `server_name`. It does not resolve DNS. A reconnect uses the pin from the snapshot that owned the deployment, until a newer snapshot swaps the pin. |
| Idle connections per deployment | 32 | HTTP/1.1. HTTP/2 uses one connection with a stream cap of 100, then a second connection. |
| Idle timeout | 90 s | |
| Connect timeout | 2 s | |
| Per-try TTFB timeout | policy, default 30 s | Time to upstream response headers. |
| Inter-chunk idle timeout | 60 s | |
| Total deadline | policy, default 600 s | Covers retries and fallbacks. |
| Header read from client | 10 s | |
| Max concurrent streams per data-plane process | 4,000 | Past this, 503 with `retry-after: 1`. Protects RSS. |
| Client response buffer | 64 KiB | If the client stops reading, stop reading upstream. This is the backpressure mechanism. Do not grow an unbounded queue. |

#### Client disconnect

Hyper signals the client body or the response as closed. The request task drops the upstream body, which aborts the HTTP/2 stream or closes the HTTP/1.1 request. We do not finish reading the upstream "for accounting" beyond a 1 second best-effort drain. Usage event status is `cancelled`. Tokens already parsed are reported; the TPM reservation is reconciled to that number, or left charged if no usage was parsed.

#### Retries, fallback, circuit breaker

Retries are dangerous because a provider may have done the work and then lost the connection, which double-bills. The commit point is the first byte of the **status line** written to the client socket, not the first body byte. Writing `HTTP/1.1 200` and then retrying would put a second status line on the same connection.

- Before that byte is written, retry on: connect error, timeout before upstream headers, connection reset before headers, HTTP 408, 502, 503, 504.
- **Do not retry 429 on the same deployment.** Fall back to the next same-family target. If none remains, return 429 and pass the upstream `Retry-After` through, clamped so it does not exceed the remaining total deadline. Do not apply the 20 ms jitter to a 429 against the deployment that just refused.
- Do not retry 400, 401, 403, 404, or 413.
- A 200 is committed as soon as its status line is written. The body is forwarded immediately. It is not buffered.
- A retryable error status is not committed yet. Buffer that error body up to **256 KiB**. If the body fits, discard it and retry or fall back. If it does not fit in 256 KiB, commit the status line and forward the bytes already read plus the rest. Do not buffer a success body, and do not use the 2 MiB request cap as a response buffer.
- After the status line is written, no retry and no fallback, including a stream that errors after the first SSE byte. The Phase 4 test is 100 concurrent streams that error after the first SSE byte and open **zero** additional upstream connections.
- Max attempts per client request: **3**, counting retries and fallbacks together.
- Backoff before a non-429 attempt 2 and 3: full jitter in `[0, 20 ms]` and `[0, 50 ms]`. If the remaining total deadline is less than 1 second, do not start another attempt.
- Fallback targets are other deployments in the **same route policy and the same protocol family**. A cross-family target fails snapshot compile. The previous snapshot stays loaded. An OpenAI chat request never falls back to Anthropic Messages through Phase 12.

Upstream `Host` and HTTP/2 `:authority` are always the pinned target's hostname (`server_name`), never the client's `Host`. After any body splice, `Content-Length` is the length of the buffer that will be written.

Circuit breaker, per deployment, per process, not in Redis:

- Closed → open after 5 consecutive retryable failures, or after an error rate above 50% in a 20 second window with at least 20 attempts.
- Open for 30 seconds.
- Half-open: one probe. Success closes. Failure re-opens.
- An open breaker is skipped during target selection. If every target is open, try the highest-priority one anyway (fail open to the upstream, not fail closed to the client) so a bad breaker cannot black-hole a provider that has recovered. Record `ih_circuit_forced_total`.

#### Rate limits and budgets

Three different counters. They are not one `f64` bucket. Money is integer micro-USD. Token counts are `u64`. There is no floating refill.

**Locks.** Each scope id has a `parking_lot::Mutex`. A request that checks several scopes acquires them in the fixed order `(org, team, project, key)` and never the reverse. The critical section is integer refill and subtract only. No `.await` while a bucket lock is held. The lease task uses the same order when it applies a grant or a refund. `AtomicU64` is the process in-flight gauge. `AtomicU32` is `max_concurrent`. There is no `f64` refill and no fetch-add that pretends a four-scope bucket is lock-free. Phase 7's test blocks the lease task and asserts request p99 moves by no more than the 1 ms already budgeted for a blocked side task.

**No Redis and no Postgres on the request.** An empty local lease is a 429. The request task does not wait for a refill, does not read `usage_rollups`, and does not open Postgres or Redis. Durability of RPM, TPM, and budgets lives in Redis keys that only the lease task touches. The lease task reads `usage_rollups` only to seed a missing budget key, and only after Redis has answered.

**RPM.** Fixed 60-second window. Redis key `rl:rpm:{window_id}:{scope}:{id}` where `window_id = floor(unix_seconds / 60)`. The lease task `INCRBY`s that key. `EXPIRE` is set to 65 seconds only when the key has no TTL (`TTL == -1`), so a grant does not slide the window. Clients stop writing a window id once it is in the past. Local lease size is `max(1, rpm / IH_REPLICA_COUNT / 6)` integer requests. The request task decrements the local integer. Empty lease denies. Redis-down behavior is the matrix under Redis unavailable. A replica does not treat a Redis failure as permission to admit `rpm` on its own.

**TPM.** Same lease shape, integer tokens, same window id, key prefix `rl:tpm:`. Estimate = `body_bytes / 4 + max_output`, where `max_output` is `max_completion_tokens`, else `max_tokens`, else 256. `body_bytes / 4` is a documented estimate, not a tokenizer. We do not call `/v1/messages/count_tokens` to admit a request. If the estimate is **greater than the TPM limit**, the answer is **429**. The estimate is not clamped down to the limit and then admitted. The request task pre-charges the estimate against the local lease only. When Redis is unreachable, TPM uses the same matrix row as RPM, counted in tokens. The single-node full-window exception in that matrix is RPM and TPM only.

Refunds do not stay on the request task and do not stop at local atomics. On completion the request task `try_send`s a signed delta `{scope, id, window_id, delta}` where `delta = actual - estimate` (negative when we over-estimated). The lease task, every 200 ms, applies deltas under the lock order. Surplus above the local grant is returned to Redis with `DECRBY` on that same window key, floored at 0. An under-estimate that the local lease cannot cover is a further lease-task grant, or `ih_tpm_overshoot_total` if Redis grants nothing. The finished response is not blocked. If the provider sent no usage, the delta is 0 and the event is `usage_source = estimated`.

RPM cluster overshoot is about zero because the counter increments at grant time and requests are 1 token. TPM overshoot is the in-flight estimates not yet refunded, bounded by one lease interval (200 ms plus one lease-task Redis RTT), not "about zero". The refund path is what makes the configured TPM the TPM clients actually get.

**Budgets.** Integer micro-USD. Not a 60-second key. Redis key `budget:{day|month}:{period_start}:{scope}:{id}`. `period_start` is UTC `YYYY-MM-DD` or `YYYY-MM`. TTL is the end of that period plus 48 hours, set only when the key has no TTL. The lease task seeds a budget key only when Redis has answered and that key is absent. If the key is present, the lease task uses the Redis counter and does not read Postgres. If Redis has answered and the key is absent, the lease task reads `sum(usage_rollups.cost_micro_usd)` for that scope and period and `SETNX`s that sum. That read is the Phase 7 seed query. `usage_rollups` does not exist in Phase 6. When Redis is down, budgets follow the fail-closed row of the matrix below. The lease task records `ih_lease_degraded` and does not open Postgres. It does not mint a new micro-USD allowance from the configured cap. The request task never reads rollups, Redis, or Postgres. The usage task remains the only data-plane Postgres writer. Local lease size is `max(1, remaining / IH_REPLICA_COUNT / 6)`. The request task pre-charges the estimated cost from the price table. The actual-minus-estimate delta goes to the lease task, same as TPM. A missing price **denies** the request when any budget applies to it. With no budget, the request proceeds and `cost_micro_usd` is null. We do not scrape provider price pages. Bootstrap seeds a price file so a fresh budgeted key is not denied; those seeds are placeholders, not invoices (see Control plane).

Restart test, Phase 6: Redis stays up. Spend 9_000_000 micro-USD of a 10_000_000 daily budget, kill the process, the next request must observe the remaining 1_000_000 on the Redis counter, not a fresh 10_000_000. The test does not require `usage_rollups`. Two-node test: a refund applied on node A increases what node B can admit on its next lease pull.

**Concurrency.** `max_concurrent` is a per-process `AtomicU32`. It is not cluster-wide. A cluster-wide cap would be a Redis round trip per request, which this design refuses. The console limits form shows the field with the label "per gateway process". Three replicas configured with `4` admit up to 12 in-flight requests. The process-wide stream cap (4,000) and the per-deployment inflight cap (default 256) are also per process. None of the three is a cluster total.

#### Redis unavailable

`ih_lease_degraded` is 1 while the lease task's last Redis call failed, and 0 after a successful grant or reconcile. The request task never waits for that call.

A grant Redis already returned has been `INCRBY`'d on the shared counter. Spending the unused part of that grant does not raise the cluster total. Minting a new grant in process memory, with Redis down, does. The single-node full-window rule is the only place a process admits work Redis has not counted. It applies to RPM and TPM, and only when `IH_REPLICA_COUNT` is 1.

| Situation | RPM and TPM | Spend budget |
| --- | --- | --- |
| Redis healthy | The lease task grants `max(1, limit / IH_REPLICA_COUNT / 6)` through the Lua script. An empty local lease is 429. | The same script, in micro-USD, against `budget:{day\|month}:{period_start}:{scope}:{id}`. |
| Redis unreachable, and the unused part of the last successful grant is still positive | Spend that remainder only. Do not refill it. | Spend that remainder only. Redis already reserved it. |
| Redis unreachable, and that remainder is zero or was never granted | `IH_REPLICA_COUNT=1`: admit up to the configured RPM or TPM for the current window, in memory, and count those admits for reconcile. `IH_REPLICA_COUNT>1`: 429. Do not give each replica the full limit, and do not give each replica `limit / IH_REPLICA_COUNT`. | 429 `budget_exceeded`, at every replica count, including 1. Do not refill from the configured cap. There is no fail-open switch. |
| Single node (`IH_REPLICA_COUNT=1`) | The row above. Local-only RPM and TPM for the current window are the specified behavior. | Fail closed once the reserved remainder is gone. One node does not spend the period's budget a second time because Redis is down. |
| Redis answers again | Reconcile, then resume leasing. | Reconcile, then resume leasing. A budget key that already exists is not re-seeded from Postgres and is not reset. |

Reconcile runs on the lease task, before any new `INCRBY` grant:

1. Flush queued refunds with `DECRBY`, floored at 0, and flush queued under-estimate top-ups.
2. For a single-node RPM or TPM window that was enforced locally, `INCRBY` the admits Redis had not already counted. If that meets or exceeds the limit, the local lease stays empty until the window id changes.
3. Drop queued RPM and TPM deltas whose window id is already in the past. A day or month budget delta stays queued. Its Redis key lives until the period end plus 48 hours.
4. The in-memory delta queue holds 65,536 events. If a budget delta cannot be queued, later requests that carry a budget return `budget_exceeded` until Redis accepts the backlog. An RPM or TPM delta that cannot be queued increments `ih_lease_reconcile_dropped_total` and is not reconstructed. That loss is one rate-limit window.

The lease task does not open Postgres on this path. The request task does not block on reconcile.

Phase 6 tests two gateway processes with `IH_REPLICA_COUNT=2` and a limit of 60 RPM. After each process has been granted one lease, Redis is stopped. Each process admits only the unused remainder of that grant, then returns 429. The sum of admits across both processes after the stop is not 120. A separate case with `IH_REPLICA_COUNT=1` admits the full RPM locally and records `ih_lease_degraded`. A budget case with Redis stopped and an empty local remainder returns `budget_exceeded` on one process and on two. When Redis starts again, the single-node RPM admits are visible on the Redis key, and the budget counter is not lower than it was when Redis stopped.

Lease Lua, called only from the lease task:

```lua
-- KEYS[1] = rl:{dimension}:{window_id}:{scope}:{id}
-- or budget:{period}:{period_start}:{scope}:{id}
-- ARGV[1] = limit, ARGV[2] = requested grant
local used = tonumber(redis.call('GET', KEYS[1]) or '0')
local grant = tonumber(ARGV[2])
local room = tonumber(ARGV[1]) - used
if room <= 0 then return 0 end
if grant > room then grant = room end
local existed = redis.call('EXISTS', KEYS[1])
redis.call('INCRBY', KEYS[1], grant)
if existed == 0 then redis.call('EXPIRE', KEYS[1], ARGV[3]) end
return grant
```

`ARGV[3]` is 65 for RPM and TPM, and seconds-until-period-end-plus-48h for budgets. The request path never calls this script. Empty local lease denies even if Redis would have had room. Under-admitting is the failure mode we want. We are not implementing GCRA in v1.

#### Usage pipeline

```mermaid
flowchart LR
  REQ[Request task] -->|try_send metadata| CH[Channel 65536]
  REQ -->|opt-in body, separate 32 MiB budget| BODY[Body queue]
  CH --> BAT[Usage task]
  BODY --> BAT
  BAT -->|COPY session temp table, merge on request_id| PG[(usage_events)]
  BAT -->|additive delta for new request_ids| ROLL[(usage_rollups)]
  BAT -->|redact, encrypt, PUT| OBJ[(object storage)]
```

The request task never touches Postgres or Redis. It `try_send`s a `UsageEvent` whose idempotency key is `request_id`. The usage task is the only data-plane Postgres writer, and the only task that writes bodies. The lease task may open a read-only connection to `usage_rollups` only after Redis has answered and the budget key is absent. When Redis is down, the lease task does not open Postgres.

Write path:

1. `COPY` the batch into a session-local temporary table `usage_apply_batch` (`CREATE TEMP TABLE ... ON COMMIT DROP`, not the shared `usage_events_staging` table). Two appliers cannot truncate each other's rows. The table is not a system of record.
2. `INSERT INTO usage_request_ids (request_id, created_at) SELECT ... ON CONFLICT (request_id) DO NOTHING RETURNING request_id`, then insert only those returned ids into the day's `usage_events` partition. Postgres will not enforce `UNIQUE (request_id)` on a table partitioned by `created_at`, because a unique constraint on a partitioned table must include the partition key. The idempotency key therefore lives in the non-partitioned `usage_request_ids` table.
3. Apply **additive** rollup deltas only for those newly inserted `request_id`s. A retried batch whose `COPY` succeeded and whose connection died before the ack does not double-count.
4. An hourly control-plane job **replaces** the open minute and the previous hour in `usage_rollups` by summing `usage_events`. It does not add a second time on top of the live deltas for those windows. A crash between the event insert and the rollup is repaired. The in-process aggregator is a hint, not the source of truth.

Partitions: the control plane pre-creates daily partitions for today and the next three days at startup and every hour. If tomorrow's partition is missing it pages `ih_partition_missing`. The data plane does not create partitions. A missing partition spills **metadata** to an encrypted local file (cap 256 MiB, encrypted with `snapshot_cek`) and increments `ih_usage_spill_total`. The spill file does not contain prompt or response bodies. On replay, a spill whose events are older than the 7-day `usage_request_ids` window is discarded rather than inserted, so a late replay cannot double-count after those id rows are gone. A test pauses Postgres while body retention is opted in and asserts the spill file does not contain the fixture prompt.

`POST /admin/drain` stops accepting, waits up to 30 seconds for inflight streams, then flushes the usage channel and the spill file before exit. Events inside the 7-day `usage_request_ids` window are inserted. A spill older than that window is discarded rather than inserted. If Postgres is still down, the encrypted spill file remains and the process exits non-zero so the operator sees the billing tail. Drain does not drop the channel on the floor.

Bodies, when the org column is `redacted` **and** object storage is configured: the request task enqueues the body on a **separate** queue whose bound is 32 MiB of bytes, not the 65536 metadata slots. The usage task redacts, then encrypts with `snapshot_cek`, then PUTs. If object storage is not configured, the effective retention mode is `off` regardless of the column, and the body queue is not used. Redaction replaces the virtual key, every provider secret in the current snapshot for that org, and substrings matching `sk-` of length at least 20. It is not a DLP product. Pattern misses are a residual risk called out in Security.

Dropped metadata (`try_send` fails because the channel is full) increments `ih_usage_dropped_total` and does not fail the client request. That counter is a page. It is not a reason to put Postgres on the admit path.

### Provider adapter

```rust
// crates/ih-core/src/provider.rs
pub struct Timeouts {
    pub connect: std::time::Duration,
    pub headers: std::time::Duration,
    pub idle: std::time::Duration,
    pub total_deadline: std::time::Instant,
}

/// Built by the kernel from the snapshot pin. `prepare` may replace
/// `headers`, `path_and_query`, and `body`. It must not replace `pinned`
/// or `server_name`. It must not allocate a second body except when the
/// kernel has already spliced (model or include_usage).
pub struct PreparedCall {
    pub method: http::Method,
    pub path_and_query: String,
    pub server_name: String,
    pub pinned: std::net::SocketAddr,
    pub headers: http::HeaderMap,
    pub body: bytes::Bytes,
    pub content_length: u64,
    pub timeouts: Timeouts,
    pub family: ProtocolFamily,
    pub capability: Capability,
}

pub enum UsageSource { Provider, Estimated }

/// Filled by `UsageParser`. Token columns stay dedicated so the Phase 7
/// COPY list does not change when a later adapter fills images or pages.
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

pub trait ProviderAdapter: Send + Sync {
    fn id(&self) -> ProviderKind;
    fn family(&self) -> ProtocolFamily; // Openai or Anthropic
    fn capabilities(&self) -> &'static [Capability];

    /// Adds provider auth and the upstream path. Does not reinterpret JSON
    /// and does not choose a different address than `pinned`.
    fn prepare(&self, call: &mut PreparedCall) -> Result<(), ProviderError>;

    /// Parse usage from a committed response without taking ownership of the
    /// bytes the client still needs. Streaming adapters feed this from the tee.
    fn usage_parser(&self) -> Box<dyn UsageParser>;
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Capability {
    TextChat,
    TextCompletions,    // reserved, no adapter in v1
    TextEmbeddings,
    CountTokens,        // Anthropic pass-through. Not an admission tokenizer.
    ImageGenerate,      // named here. No adapter in Phases 0–12.
    ImageEdit,
    VideoGenerate,
    VisionOcr,
    AudioTranscribe,
    AudioSpeech,
}
```

`ih-core` names every modality in that enum. That is intentional. Real image, OCR, and video adapters stay out of Phases 0–12 and out of `ih-gateway`. The Phase 12 check is the route-crate allowlist in Repo layout, not a grep for the words `ocr` or `image`.

`prepare` may set `headers`, `path_and_query`, and `body` only, and only from the credential the kernel already pinned. A future OCR adapter that translates is explicit in that adapter and is not allowed to run for `TextChat`. The kernel calls `authenticate → authorize(capability) → rate limit → adapter.prepare → pool → observe` for every capability. The Phase 12 route returns 501 after auth, capability authorize, and rate limit, and before `prepare`.

`CountTokens` is its own capability. Admission of `POST /v1/messages/count_tokens` checks `CountTokens`, not `TextChat`. A key allow-list entry that allows a model for `TextChat` also allows `CountTokens` for that same model. RPM still applies. TPM pre-charges the usual estimate; the parser then sets `output_tokens = 0` and `input_tokens` from the count response, and the signed delta goes back through the lease task. The count call is still a pass-through. It is not called to admit any other request.

### Modality metering dimensions

| Capability | What we meter | v1 |
| --- | --- | --- |
| `text.chat`, `text.completions` | input tokens, output tokens, cache read tokens, cache write tokens | chat in v1, completions deferred |
| `text.count_tokens` | input tokens from the count response, output tokens 0 | v1, pass-through |
| `text.embeddings` | input tokens. Vector count is not a separate `Usage` field in v1. | v1 |
| `image.generate`, `image.edit` | image count, width × height pixels | post-GA |
| `video.generate` | seconds, resolution class | post-GA. OpenAI's videos API is an async job (`POST /v1/videos` returns `status: queued`), so this adapter is not a stream splice. The kernel still fits: `prepare` forwards the job body, the usage parser reads `seconds` from the create response. Polling routes are reserved with it. |
| `vision.ocr` | pages, pixels | post-GA |
| `audio.transcribe` | audio seconds | post-GA |
| `audio.speech` | characters, or seconds if that is all the provider returns | post-GA |

The catalog row has a `capability` column. The console hides actions for capabilities with no enabled deployment. The data plane rejects a key whose allow-list names a model of a capability the route does not serve (403 `model_not_allowed`).

### Control plane

FastAPI, Pydantic v2, SQLAlchemy 2, Alembic. One process. It serves the console's static build from `/` so the session cookie is same-origin and we do not run a second Node server. Vite is the build tool, not Next.js: this is an authenticated dashboard, not a marketing site, and it does not need SSR or a Node runtime in production.

**Session choice: httpOnly cookie, not a bearer token in `localStorage`.**

- Cookie name `ih_session`. The value is 32 CSPRNG bytes, base64url. The row stores `SHA-256` of those bytes. `sessions.id` is a UUIDv7 and is not the cookie. A database read is not a session theft.
- `HttpOnly`, `Secure` (off only when `IH_DEV_INSECURE_COOKIES=1`), `SameSite=Lax`, `Path=/`. Idle expiry is 12 hours from `last_seen_at`. Absolute expiry is 7 days from `created_at` (`absolute_expires_at`). `last_seen_at` is written at most once per 5 minutes.
- Session row lives in Postgres, not Redis, so a minimal install does not lose logins when Redis restarts.
- Unsafe methods require header `X-CSRF-Token` equal to a non-HttpOnly cookie `ih_csrf`. Failure is 403.
- Login is rate-limited in the control plane, through Redis, not through the data-plane lease: 10 failures per client IP per 5 minutes and 5 failures per email per 5 minutes. This is the only control-plane use of Redis on a request, and it is not the inference path. Argon2id parameters are memory 19 MiB (`m=19456` KiB), iterations `t=2`, parallelism `p=1`.
- Bootstrap creates the owner from `IH_BOOTSTRAP_ADMIN_EMAIL`. The password is written to `/var/lib/ih/bootstrap-password` mode `0600`. It is not printed to stdout, stderr, or the audit log. `users.must_change_password` is true. The first session may call only `POST /api/v1/me/password` until that flag is cleared.
- The console origin sends `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`. No inline script. The control plane sends no CORS headers in v1. A test asserts `access-control-allow-origin` is absent.
- Automation does not use the browser session. It uses a row in `admin_keys`, prefix `ihk_admin_`, one org, role admin, not owner. The data plane rejects `ihk_admin_` on `/v1/*`. The control plane rejects `ihk_live_` and `ihk_test_` on `/api/*`. An admin key can create more admin keys. It cannot delete the org and cannot create an owner.

RBAC is a dependency on every control-plane route, including reads. `GET /internal/snapshot` is not on port 8000. `ih-control` binds it on `0.0.0.0:8001` inside its container, with no host-port publish and no ingress route. The data plane pulls `http://ih-control:8001/internal/snapshot`. The two processes do not share a network namespace, so `127.0.0.1:8001` is the wrong dial address. The listener trusts `IH_INTERNAL_TOKEN`, not the VPC and not the session cookie.

### Console information architecture

Routes, all behind the session:

| Page | Job | Empty | Loading | Error |
| --- | --- | --- | --- | --- |
| Org switcher | Lists orgs the user belongs to. One org in the first self-host, still shown. | "No organization" only if bootstrap failed. | Skeleton list. | Retry, no stack trace. |
| Teams | Create and list teams in the org. | Explains that projects live inside a team. Button if the role can create. | Table skeleton. | Inline banner. |
| Projects | Projects of one team. Shows environment. | "Create a project to issue a key." | Skeleton. | Inline. |
| API keys | Issue, revoke, show the plaintext once in a modal that cannot be reopened. | "No keys." | Skeleton. | Inline. |
| Providers | Add a credential. After save, the UI shows name, provider, base URL, last four of nothing — the secret is not returned. | "Add a provider." | Skeleton. | Inline, and a specific message if the base URL failed the SSRF check. |
| Routes | Model alias, capability, weighted targets, retries, timeouts. | "No routes. Requests will 404." | Skeleton. | Inline. |
| Limits | RPM, TPM, and max concurrent for a scope. The concurrent field is labeled "per gateway process". | "No limits. This dimension is uncapped." | Skeleton. | Inline. |
| Usage | Rollups by project, key, model. | "No traffic in this range." | Skeleton chart. | Inline. |
| Logs | Request metadata. Bodies only if the org opted in, and then redacted. | "Logging is on, nothing recorded." | Skeleton. | Inline. |
| Audit | Control-plane mutations. | "No events." | Skeleton. | Inline. |
| Settings | Org name, retention display, SSO placeholder until Phase 11, snapshot revision the data plane last acknowledged if we have it. | n/a | Form skeleton. | Inline. |

The console does not get a design-system program. It gets forms that operate the gateway. Phase 8 ships the pages above with accessible labels and the three states. It does not ship theming, white-label, or a marketing homepage.

## API and interface changes

There is no existing API. This is the v1 surface.

### Data plane, text GA

Both families share port 8080. They mostly do not share paths. The one real collision is the models collection, which both vendors now publish.

| Method and path | Family | Phase | Notes |
| --- | --- | --- | --- |
| `POST /v1/chat/completions` | OpenAI | 1 | Stream and non-stream. [Create chat completion](https://platform.openai.com/docs/api-reference/chat/streaming). |
| `POST /v1/embeddings` | OpenAI | 3 | [Create embeddings](https://developers.openai.com/api/reference/resources/embeddings/). |
| `GET /v1/models` | Collision | 3 | Dispatch below. Returns the **catalog the key may call**, not the provider's full list. |
| `GET /v1/models/{model_id}` | Collision | 3 | Same dispatch. 404 if the key cannot call it. |
| `POST /v1/messages` | Anthropic | 2 | Stream and non-stream. [Messages](https://platform.claude.com/docs/en/api/overview). |
| `POST /v1/messages/count_tokens` | Anthropic | 2 | Still GA as of 2026-12-15. [Count tokens](https://platform.claude.com/docs/en/api/messages/count_tokens). Pass-through to the selected Anthropic deployment. Not used for admission. |
| `GET /healthz` | Gateway | 1 | 200 if the process is up. Does not check upstreams. |
| `POST /v1/completions` | OpenAI legacy | deferred | Still in OpenAI's reference and still served by some local servers. A third schema and a third fixture set for a legacy API. Not in Phases 0–12. |
| `POST /v1/responses` | OpenAI | deferred | OpenAI's own chat docs tell new projects to prefer Responses, and the streaming guide uses semantic events (`response.output_text.delta`, `response.completed`) rather than chat chunks ([streaming guide](https://developers.openai.com/api/docs/guides/streaming-responses)). The event surface includes stored responses, background mode, and hosted tools. Chat completions remain the interoperability path that LiteLLM, Bifrost, and OpenRouter all still lead with. Reserve the path. Do not implement it in v1. |
| `POST /v1/messages/batches` | Anthropic | reserved | Listed as GA by Anthropic. Not implemented. Must not fall through into the messages handler. Explicit 501. |
| `POST /v1/images/generations`, `POST /v1/images/edits`, `POST /v1/images/variations` | OpenAI | reserved | [Images reference](https://developers.openai.com/api/reference/). First adapter is post-GA. |
| `POST /v1/audio/transcriptions`, `POST /v1/audio/speech` | OpenAI | reserved | Post-GA. |
| `POST /v1/videos`, `GET /v1/videos/{id}` | OpenAI | reserved | [Create video](https://developers.openai.com/api/reference/resources/videos/methods/create/). Async job. Post-GA. |
| `POST /v1/ocr` | Neutral | reserved | Not an OpenAI or Anthropic path. Phase 12 returns 501 with a catalog capability of `vision.ocr`. |

#### Models-list dispatch

`GET /v1/models` is both [OpenAI's list](https://developers.openai.com/api/reference/) and [Anthropic's list](https://platform.claude.com/docs/en/api/models/list). The shapes differ (OpenAI `object: "list"` and `owned_by`; Anthropic `type: "model"`, `display_name`, `capabilities`, cursor pagination).

Dispatch, evaluated in order:

1. Path starts with `/v1/messages` → Anthropic family. `/v1/messages/batches` is the 501 above, not a messages call.
2. Path is `/v1/chat/completions`, `/v1/embeddings`, `/v1/completions`, `/v1/responses`, `/v1/images/...`, `/v1/audio/...`, `/v1/videos...` → OpenAI family.
3. Path is `/v1/models` or `/v1/models/{id}`:
   - If header `anthropic-version` is present → Anthropic shape.
   - Else → OpenAI shape.
4. Anything else → 404 in the OpenAI error shape.

Anthropic's current docs show both `x-api-key` and `Authorization: Bearer`, and a models example that sends `anthropic-version: 2026-10-21`. Bearer alone is therefore not a safe discriminator. `anthropic-version` is. Clients that want the Anthropic model list send that header, which Anthropic's own examples already do.

We accept the virtual key from `Authorization: Bearer <ihk_...>` or from `x-api-key: <ihk_...>`, on every data-plane route. Provider credentials are attached by the gateway. A client that sends a provider key is ignored; we do not forward the client's credential upstream.

`anthropic-version` from the client is forwarded unchanged on Anthropic-family calls. If the client omitted it, the gateway sets the deployment's `anthropic_version_default`, which ships as `2023-06-01` because that is the long-standing documented version, and which is overridable per deployment because Anthropic has published newer version strings (the models example uses `2026-10-21`). We do not hardcode a new version in Rust.

#### Error bodies the gateway itself generates

OpenAI family:

```json
{"error": {"message": "model not allowed", "type": "invalid_request_error", "param": "model", "code": "model_not_allowed"}}
```

Anthropic family:

```json
{"type": "error", "error": {"type": "invalid_request_error", "message": "model not allowed"}}
```

| Condition | HTTP | OpenAI `code` | Anthropic `error.type` |
| --- | --- | --- | --- |
| Missing or bad key | 401 | `invalid_api_key` | `authentication_error` |
| Model not on the key or project | 403 | `model_not_allowed` | `permission_error` |
| RPM, TPM, or budget | 429 | `rate_limit_exceeded` or `budget_exceeded` | `rate_limit_error` |
| Body too large | 413 | `request_too_large` | `request_too_large` |
| No route for this model | 404 | `model_not_found` | `not_found_error` |
| Upstream headers timeout, or attempts exhausted after a timeout | 504 | `upstream_timeout` | `timeout_error` |
| Upstream connection failure before a status line | 502 | `upstream_connect` | `api_error` |
| Reserved route | 501 | `not_implemented` | `not_implemented_error` |
| Snapshot not loaded yet | 503 | `gateway_not_ready` | `api_error` |

429 responses include `retry-after` in seconds.

Mid-stream upstream failure, after the client has received a 200:

- OpenAI: write one SSE data frame `{"error": {"message": "...", "type": "upstream_error", "code": "upstream_error"}}` and close. Do not send `data: [DONE]`.
- Anthropic: write `event: error` and `data: {"type":"error","error":{"type":"api_error","message":"..."}}`, which is the event the streaming reference already defines, then close.

#### Auth header forwarded upstream

| Family | Header the gateway sets | Header the gateway does not forward |
| --- | --- | --- |
| OpenAI | `Authorization: Bearer <provider key>` | Client `Authorization`, `x-api-key`, `cookie` |
| Anthropic | `x-api-key: <provider key>`, `anthropic-version` | Client auth headers, `cookie` |

The accept step's allowlist is the only forward rule: `content-type`, `accept`, `anthropic-version`, `anthropic-beta`. `anthropic-beta` is forwarded when the client sent it, because it is on that list. `anthropic-user-profile-id` is dropped because it is not on the list, and so is every other `anthropic-*` name. A client header is forwarded only after it is added to the allowlist and a test names it. The gateway sets the provider `Authorization` or `x-api-key`, and sets `Host` and HTTP/2 `:authority` from the pin. The "does not forward" column above names headers that are consumed or stripped. It is not a denylist that implies every other client header is forwarded.

### Control plane API

Base path `/api/v1` on port 8000. Every route requires a session or an admin key, plus the permission in the RBAC matrix, except `POST /api/v1/login` and `POST /api/v1/invitations/{id}/accept`. Org, team, project, user, invitation, deployment, and credential ids in URLs are UUIDs. Inference key ids and admin key ids in URLs are the standard base64 of the 16-byte id. `GET /internal/snapshot` is not in this table and is not served on port 8000. It is `GET http://ih-control:8001/internal/snapshot`, bound on the control container at `0.0.0.0:8001` with no host-port publish.

| Method and path | Permission | Purpose |
| --- | --- | --- |
| `POST /api/v1/login` | public | `{email, password}`. Sets cookies. Rate-limited. |
| `POST /api/v1/logout` | session | Revokes the session row. |
| `GET /api/v1/me` | session | User, org memberships, team memberships, `must_change_password`. |
| `POST /api/v1/me/password` | session | `{current_password, new_password}`. The only mutating route allowed while `must_change_password` is set. |
| `GET /api/v1/orgs` | session | Orgs the user can see. |
| `PATCH /api/v1/orgs/{org_id}` | `org.update` | `{name}`. |
| `DELETE /api/v1/orgs/{org_id}` | `org.delete` | Owner only. Admin keys are rejected. |
| `GET /api/v1/orgs/{org_id}/teams` | `team.read` | |
| `POST /api/v1/orgs/{org_id}/teams` | `team.create` | `{name, slug}` → `{id, name, slug}`. |
| `PATCH /api/v1/teams/{team_id}` | `team.update` | `{name}`. |
| `DELETE /api/v1/teams/{team_id}` | `team.delete` | Refuses if projects remain. |
| `GET /api/v1/teams/{team_id}/members` | `team.read` | `{user_id, email, role}`. |
| `POST /api/v1/teams/{team_id}/members` | `team.member.manage` | `{user_id, role}` where `role` is `team_admin`, `developer`, or `viewer`. |
| `PATCH /api/v1/teams/{team_id}/members/{user_id}` | `team.member.manage` | `{role}`. |
| `DELETE /api/v1/teams/{team_id}/members/{user_id}` | `team.member.manage` | |
| `POST /api/v1/orgs/{org_id}/invitations` | `invitation.create` | See bodies below. Token returned once. |
| `DELETE /api/v1/invitations/{id}` | `invitation.create` | |
| `POST /api/v1/invitations/{id}/accept` | public | `{token, name, password}`. Creates the user. No session until login. |
| `GET /api/v1/teams/{team_id}/projects` | `project.read` | |
| `POST /api/v1/teams/{team_id}/projects` | `project.create` | `{name, slug, environment}`. |
| `PATCH /api/v1/projects/{project_id}` | `project.update` | Name, slug, or `ip_allowlist`. Not environment. |
| `DELETE /api/v1/projects/{project_id}` | `project.delete` | Revokes keys first, in the same transaction. |
| `GET /api/v1/projects/{project_id}/keys` | `key.read` | Metadata only. |
| `POST /api/v1/projects/{project_id}/keys` | `key.create` | Returns plaintext once. Production also requires `key.create_production`. |
| `POST /api/v1/keys/{key_id}/revoke` | `key.revoke` | |
| `GET /api/v1/orgs/{org_id}/credentials` | `credential.read` | No secret. |
| `POST /api/v1/orgs/{org_id}/credentials` | `credential.create` | Body contains the secret once. Response does not. |
| `DELETE /api/v1/credentials/{credential_id}` | `credential.delete` | Refuses if a deployment still references it. |
| `GET /api/v1/orgs/{org_id}/deployments` | `deployment.read` | |
| `POST /api/v1/orgs/{org_id}/deployments` | `deployment.write` | See bodies below. |
| `PATCH /api/v1/deployments/{id}` | `deployment.write` | `{enabled}`. |
| `DELETE /api/v1/deployments/{id}` | `deployment.write` | Refuses if a route target still references it. |
| `GET /api/v1/orgs/{org_id}/routes` | `policy.read` | |
| `PUT /api/v1/projects/{project_id}/routes/{model}` | `policy.write` | Production projects also require `policy.write_production`. |
| `GET /api/v1/budgets` | `budget.read` | Query `scope_type`, `scope_id`. |
| `PUT /api/v1/budgets` | `budget.write` | See bodies below. |
| `DELETE /api/v1/budgets` | `budget.write` | Query `scope_type`, `scope_id`, `period`. |
| `GET /api/v1/rate-limits` | `rate_limit.read` | Query `scope_type`, `scope_id`. |
| `PUT /api/v1/rate-limits` | `rate_limit.write` | See bodies below. |
| `DELETE /api/v1/rate-limits` | `rate_limit.write` | Query `scope_type`, `scope_id`. |
| `GET /api/v1/orgs/{org_id}/prices` | `price.read` | |
| `PUT /api/v1/orgs/{org_id}/prices` | `price.write` | Upsert one price row. `source` becomes `operator`. |
| `POST /api/v1/orgs/{org_id}/admin-keys` | `admin_key.create` | `{name, expires_at}` → token once. |
| `GET /api/v1/orgs/{org_id}/admin-keys` | `admin_key.create` | Metadata only. |
| `POST /api/v1/admin-keys/{id}/revoke` | `admin_key.revoke` | |
| `GET /api/v1/orgs/{org_id}/usage` | `usage.read` or `usage.read_cost_only` | Billing receives cost and tokens, not `request_id`. |
| `GET /api/v1/orgs/{org_id}/audit` | `audit.read` | |
| `GET /api/v1/orgs/{org_id}/requests` | `request.read` | Metadata. Bodies only when opted in. Billing does not hold this permission. |
| `POST /api/v1/orgs/{org_id}/memberships` | `membership.manage` | `{user_id, role}`. Role `owner` is rejected when the actor is an admin key. |
| `DELETE /api/v1/orgs/{org_id}/memberships/{user_id}` | `membership.manage` | Cannot remove the last owner. |

OpenAPI is generated from the FastAPI app and checked in at `contracts/control.openapi.yaml`. CI fails on a drift.

#### Request and response bodies the table does not spell out

Deployments. `POST /api/v1/orgs/{org_id}/deployments` body:

```json
{"credential_id": "uuid", "provider_model": "gpt-4.1-mini", "capability": "text.chat"}
```

Response `201`:

```json
{"id": "uuid", "credential_id": "uuid", "provider_model": "gpt-4.1-mini", "capability": "text.chat", "enabled": true}
```

`PATCH` body is `{"enabled": false}`. `GET` returns the same object as an array. The response never includes the provider secret.

Team members. `POST` and `PATCH` body:

```json
{"user_id": "uuid", "role": "developer"}
```

`role` is `team_admin`, `developer`, or `viewer`. Response is that object plus `email`.

Invitations. `POST /api/v1/orgs/{org_id}/invitations` body:

```json
{"email": "a@example.com", "org_role": "member", "team_id": "uuid", "team_role": "developer"}
```

`org_role` is `member`, `admin`, or `billing`. It is never `owner`. `team_id` and `team_role` are optional together. Response `201` is `{id, email, expires_at, token}`. `token` is shown once and stored as SHA-256. The response has no password. `POST /api/v1/invitations/{id}/accept` body is `{token, name, password}` and returns `{user_id}` with no session cookie. Until an invitation is accepted, the bootstrap owner is the only user.

Prices. `PUT` body:

```json
{"provider": "openai", "provider_model": "gpt-4.1-mini", "capability": "text.chat", "input_micro_usd_per_mtok": 150000, "output_micro_usd_per_mtok": 600000, "cache_read_micro_usd_per_mtok": 0, "cache_write_micro_usd_per_mtok": 0}
```

Integers only. Bootstrap loads `deploy/prices.seed.json` into `price_table` with `source = 'seed'`. The numbers in that file are explicit placeholders so a budgeted key can be admitted. They are not claimed to be any vendor's list price. A deployment with no seed file and no operator price still denies when a budget applies. `GET` returns the rows including `source`.

Budgets. `PUT /api/v1/budgets` body:

```json
{"scope_type": "project", "scope_id": "uuid", "period": "day", "amount_micro_usd": 10000000}
```

`period` is `day` or `month`, both UTC. `GET` returns the matching rows. `DELETE` takes the same identity as query parameters.

Rate limits. `PUT /api/v1/rate-limits` body:

```json
{"scope_type": "key", "scope_id": "base64-16-bytes", "rpm": 60, "tpm": 100000, "max_concurrent": 4}
```

Any of `rpm`, `tpm`, `max_concurrent` may be null, which means no cap on that dimension. Scope id for a key is the 16-byte id, not a UUID. `max_concurrent` is per gateway process, not a cluster total. The console labels it "per gateway process". RPM and TPM are cluster limits while Redis is healthy, and they follow the Redis-unavailable matrix when it is not. A budget has no fail-open control.

Admin keys. `POST` body `{"name": "ci", "expires_at": null}`. Response `201` is `{id, name, prefix: "ihk_admin_", token, expires_at}`. `token` is shown once. `GET` returns `{id, name, prefix, expires_at, revoked_at, created_at}` and not the hash. The actor must be owner, org admin, or an existing admin key of that same org. One org per key. The key cannot call `/v1`.

Virtual key create. Body `{name, expires_at, model_allowlist}`. The environment is not in the body. The prefix is `ihk_live_` when `projects.environment` is `production` and `ihk_test_` when it is `development`. A stored prefix that disagrees fails snapshot compile. Response once: `{id, prefix, token}`. `GET` returns metadata and not `secret_hash`.

Route replace. Body `{capability, strategy, max_attempts, per_try_timeout_ms, total_timeout_ms, targets: [{position, deployment_id, weight}]}`. If `projects.environment` is `production`, the caller needs `policy.write_production` in addition to `policy.write`. A developer's `policy.write` does not retarget a production route.

### RBAC matrix

Two membership tables. An org role does not implicitly create a team membership row. `owner` and org `admin` are not team-membership rows, and they pass team checks for every team in the org. An org `member` with no team role holds `org.read` only and sees the switcher. Billing is not a team role.

The admin-key column is org `admin` minus `org.delete`. An admin key cannot grant `owner` and cannot call `DELETE /api/v1/orgs/{org_id}`. It can hold `admin_key.create` and `admin_key.revoke`.

Cells are `yes`, `no`, or `team` (that role, limited to teams the user belongs to, and to projects of those teams). `dev` means development projects only.

| Permission | owner | org admin | billing | team_admin | developer | viewer | admin key |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `org.read` | yes | yes | yes | yes | yes | yes | yes |
| `org.update` | yes | yes | no | no | no | no | yes |
| `org.delete` | yes | no | no | no | no | no | no |
| `team.create` | yes | yes | no | no | no | no | yes |
| `team.read` | yes | yes | no | team | team | team | yes |
| `team.update` | yes | yes | no | team | no | no | yes |
| `team.delete` | yes | yes | no | no | no | no | yes |
| `team.member.manage` | yes | yes | no | team | no | no | yes |
| `project.create` | yes | yes | no | team | no | no | yes |
| `project.read` | yes | yes | no | team | team | team | yes |
| `project.update` | yes | yes | no | team | no | no | yes |
| `project.delete` | yes | yes | no | team | no | no | yes |
| `key.create` | yes | yes | no | team | dev | no | yes |
| `key.create_production` | yes | yes | no | team | no | no | yes |
| `key.read` | yes | yes | no | team | team | team | yes |
| `key.revoke` | yes | yes | no | team | dev | no | yes |
| `credential.create` | yes | yes | no | no | no | no | yes |
| `credential.read` | yes | yes | no | team | no | no | yes |
| `credential.delete` | yes | yes | no | no | no | no | yes |
| `deployment.read` | yes | yes | no | team | team | no | yes |
| `deployment.write` | yes | yes | no | no | no | no | yes |
| `policy.read` | yes | yes | no | team | team | team | yes |
| `policy.write` | yes | yes | no | team | dev | no | yes |
| `policy.write_production` | yes | yes | no | team | no | no | yes |
| `budget.read` | yes | yes | yes | team | no | team | yes |
| `budget.write` | yes | yes | yes | team | no | no | yes |
| `rate_limit.read` | yes | yes | yes | team | team | team | yes |
| `rate_limit.write` | yes | yes | no | team | no | no | yes |
| `price.read` | yes | yes | yes | team | no | no | yes |
| `price.write` | yes | yes | no | no | no | no | yes |
| `usage.read` | yes | yes | no | team | team | team | yes |
| `usage.read_cost_only` | yes | yes | yes | team | team | team | yes |
| `request.read` | yes | yes | no | team | team | team | yes |
| `audit.read` | yes | yes | no | team | no | team | yes |
| `membership.manage` | yes | yes | no | no | no | no | yes |
| `invitation.create` | yes | yes | no | team | no | no | yes |
| `admin_key.create` | yes | yes | no | no | no | no | yes |
| `admin_key.revoke` | yes | yes | no | no | no | no | yes |

`policy.write` for `developer` is true only when `projects.environment = development`. Changing targets on a production route requires `policy.write_production`, which `developer` does not have. A `team_admin` has it for projects of their own team. That check is in the route handler, not only in this prose.

`key.create` for `developer` inserts only into a development project. `key.create_production` is what a production project requires on top of `key.create`. `key.revoke` for `developer` revokes development keys only.

A `team_admin` invitation may set `org_role` only to `member` and `team_id` only to a team they administer. Org admin, owner, and admin keys may set `member`, `admin`, or `billing`. Nobody invites an `owner`.

Phase 5 tests every `no` cell with a user of that role and expects 403. That matrix test is not the IDOR test. Separately, a user in org A who presents org B's id gets 403, and a developer in team A who calls team B's project URL gets 403. Both are 403, not 404, so the suite does not teach a different status for "exists" versus "forbidden". Phase 10 re-runs both suites.

## Data model

Postgres is the system of record for everything an operator edits and for usage rollups. Redis holds the encrypted snapshot and lease counters. The data-plane process holds the decrypted snapshot, token buckets, and circuit-breaker state. Provider plaintext exists only in control-plane memory during compile and in data-plane memory after decrypt. It is not a column.

### Tables

Types are Postgres. `timestamptz` throughout. Row ids that are never embedded in a bearer token (organizations, users, teams, projects, sessions, deployments, usage event ids, audit events, invitations) are UUIDv7 generated by the control plane so they sort by time. Inference key ids and admin key ids are 16 CSPRNG bytes (`bytea`), not UUIDv7. The session cookie is not `sessions.id`.

```sql
create table organizations (
  id uuid primary key,
  name text not null,
  slug text not null unique,
  request_body_retention text not null default 'off', -- off | redacted
  created_at timestamptz not null,
  updated_at timestamptz not null
);

create table users (
  id uuid primary key,
  email text not null unique,
  name text not null,
  password_hash text,              -- argon2id m=19456 KiB, t=2, p=1; null when OIDC-only
  must_change_password boolean not null default false,
  disabled_at timestamptz,
  created_at timestamptz not null
);

create table sessions (
  id uuid primary key,             -- not the cookie
  user_id uuid not null references users(id),
  token_hash bytea not null unique, -- SHA-256 of the 32-byte cookie
  csrf_token text not null,
  last_seen_at timestamptz not null,
  absolute_expires_at timestamptz not null, -- created_at + 7 days
  created_at timestamptz not null,
  ip inet,
  user_agent text
);
create index sessions_user_id_idx on sessions (user_id);
-- idle expiry is last_seen_at + 12 hours, evaluated in the request, not a second column
-- last_seen_at is updated at most once per 5 minutes

create table org_memberships (
  org_id uuid not null references organizations(id),
  user_id uuid not null references users(id),
  role text not null check (role in ('owner', 'admin', 'billing', 'member')),
  created_at timestamptz not null,
  primary key (org_id, user_id)
);

create table teams (
  id uuid primary key,
  org_id uuid not null references organizations(id),
  name text not null,
  slug text not null,
  created_at timestamptz not null,
  unique (org_id, slug)
);
create index teams_org_id_idx on teams (org_id);

create table team_memberships (
  team_id uuid not null references teams(id),
  user_id uuid not null references users(id),
  role text not null check (role in ('team_admin', 'developer', 'viewer')),
  created_at timestamptz not null,
  primary key (team_id, user_id)
);

create table projects (
  id uuid primary key,
  org_id uuid not null references organizations(id),
  team_id uuid not null references teams(id),
  name text not null,
  slug text not null,
  environment text not null check (environment in ('production', 'development')),
  ip_allowlist cidr[] not null default '{}',
  created_at timestamptz not null,
  unique (team_id, slug),
  unique (id, org_id, team_id)
);
create index projects_org_id_idx on projects (org_id);
create index projects_team_id_idx on projects (team_id);
```

**Why a project belongs to a team, not directly to an org.** LiteLLM's enterprise hierarchy is `Organization > Team > Project > Key` ([project management](https://docs.litellm.ai/docs/proxy/project_management)). A project is a use case inside a team, and its keys are also the team's keys for budget purposes. Portkey's enterprise model is `Organization > Workspace`, and a workspace collapses team and project into one bucket ([workspaces](https://portkey.ai/docs/virtual_key_old/product/enterprise-offering/org-management/workspaces)). The product requirement is that users create both teams and projects, so the LiteLLM shape fits and the Portkey shape does not. Every project has a team. Bootstrap creates a team named `general` so a single-team install is not blocked. Org-level projects with a null team are not in the schema, because a nullable `team_id` becomes a second authorization path that the matrix above does not have.

```sql
create table snapshot_state (
  id int primary key check (id = 1),
  desired_revision bigint not null,
  published_revision bigint not null
);

create table invitations (
  id uuid primary key,
  org_id uuid not null references organizations(id),
  email text not null,
  org_role text not null check (org_role in ('member', 'admin', 'billing')),
  team_id uuid references teams(id),
  team_role text check (team_role in ('team_admin', 'developer', 'viewer')),
  token_hash bytea not null,          -- SHA-256 of the one-time invite token
  expires_at timestamptz not null,
  accepted_at timestamptz,
  created_by uuid not null references users(id),
  created_at timestamptz not null,
  check ((team_id is null) = (team_role is null))
);

create table virtual_keys (
  id bytea primary key,                -- 16 CSPRNG bytes, not a UUIDv7
  org_id uuid not null,
  team_id uuid not null,
  project_id uuid not null,
  name text not null,
  key_prefix text not null check (key_prefix in ('ihk_live_', 'ihk_test_')),
  secret_hash bytea not null,          -- SHA-256 of the 32-byte secret
  model_allowlist text[],              -- null means the project's routes
  expires_at timestamptz,
  revoked_at timestamptz,
  created_by uuid not null references users(id),
  created_at timestamptz not null,
  foreign key (project_id, org_id, team_id)
    references projects (id, org_id, team_id)
);
create index virtual_keys_project_idx on virtual_keys (project_id) where revoked_at is null;

create table admin_keys (
  id bytea primary key,                -- 16 CSPRNG bytes
  org_id uuid not null references organizations(id),
  name text not null,
  secret_hash bytea not null,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_by uuid not null references users(id),
  created_at timestamptz not null
);
```

There is no `virtual_keys.environment`. The only environment column is `projects.environment`. The token prefix is derived from it: `production` → `ihk_live_`, `development` → `ihk_test_`. Snapshot compile rejects a stored prefix that disagrees with the project. Admin keys are not virtual keys and are not copied into the snapshot.

```sql

create table provider_credentials (
  id uuid primary key,
  org_id uuid not null references organizations(id),
  name text not null,
  provider text not null check (provider in ('openai', 'anthropic', 'openai_compatible', 'anthropic_compatible')),
  base_url text not null,             -- scheme, host, port, path. No userinfo, query, or fragment.
  anthropic_version_default text,
  ciphertext bytea not null,          -- AES-256-GCM(dek, secret), AAD = credential_id || org_id
  nonce bytea not null,               -- 12 bytes, secret ciphertext
  dek_wrapped bytea not null,         -- AES-256-GCM(wrap_key, dek), same AAD
  dek_nonce bytea not null,           -- 12 bytes, wrapped DEK
  created_at timestamptz not null,
  unique (org_id, name)
);

create table deployments (
  id uuid primary key,
  org_id uuid not null references organizations(id),
  credential_id uuid not null references provider_credentials(id),
  provider_model text not null,
  capability text not null,
  enabled boolean not null default true,
  created_at timestamptz not null
);

create table route_policies (
  id uuid primary key,
  project_id uuid not null references projects(id),
  public_model text not null,
  capability text not null,
  strategy text not null check (strategy in ('priority', 'weighted')),
  max_attempts int not null default 3 check (max_attempts between 1 and 3),
  per_try_timeout_ms int not null default 30000,
  total_timeout_ms int not null default 600000,
  unique (project_id, public_model)
);

create table route_policy_targets (
  policy_id uuid not null references route_policies(id) on delete cascade,
  position int not null check (position between 0 and 7),
  deployment_id uuid not null references deployments(id),
  weight int not null default 1 check (weight between 0 and 1000),
  primary key (policy_id, position)
);

create table budget_policies (
  id uuid primary key,
  scope_type text not null check (scope_type in ('org', 'team', 'project', 'key')),
  scope_id text not null,             -- uuid text, or standard base64 when scope_type = key
  period text not null check (period in ('day', 'month')),
  amount_micro_usd bigint not null check (amount_micro_usd >= 0),
  unique (scope_type, scope_id, period)
);

create table rate_limit_policies (
  id uuid primary key,
  scope_type text not null check (scope_type in ('org', 'team', 'project', 'key')),
  scope_id text not null,
  rpm int check (rpm is null or rpm > 0),
  tpm int check (tpm is null or tpm > 0),
  max_concurrent int check (max_concurrent is null or max_concurrent > 0),
  unique (scope_type, scope_id)
);
```

All applicable scopes are enforced. A request must fit the key limit and the project limit and the team limit and the org limit. A null policy means "no limit at that scope", not "deny".

```sql
create table price_table (
  id uuid primary key,
  provider text not null,
  provider_model text not null,
  capability text not null,
  currency text not null default 'USD',
  input_micro_usd_per_mtok bigint,
  output_micro_usd_per_mtok bigint,
  cache_read_micro_usd_per_mtok bigint,
  cache_write_micro_usd_per_mtok bigint,
  effective_from date not null,
  source text not null check (source in ('seed', 'operator')),
  unique (provider, provider_model, capability, effective_from)
);

create table usage_rollups (
  bucket_start timestamptz not null,          -- truncated to the minute, UTC
  org_id uuid not null,
  team_id uuid not null,
  project_id uuid not null,
  key_id bytea not null,
  public_model text not null,
  capability text not null,
  requests bigint not null,
  cancelled bigint not null,
  errors bigint not null,
  input_tokens bigint not null,
  output_tokens bigint not null,
  cache_read_tokens bigint not null,
  cache_write_tokens bigint not null,
  estimated_requests bigint not null,
  cost_micro_usd bigint,
  latency_ms_sum bigint not null,
  latency_ms_max int not null,
  metrics jsonb not null default '{}',
  primary key (bucket_start, key_id, public_model, capability)
);

-- Idempotency for usage. Not partitioned: UNIQUE(request_id) cannot be
-- enforced on usage_events, which is partitioned by created_at.
-- Phase 11 deletes rows with created_at older than 7 days. A spill older
-- than that window is discarded rather than inserted.
create table usage_request_ids (
  request_id uuid primary key,
  created_at timestamptz not null
);

create table usage_events (
  id uuid not null,                           -- UUIDv7
  created_at timestamptz not null,
  org_id uuid not null,
  team_id uuid not null,
  project_id uuid not null,
  key_id bytea not null,
  request_id uuid not null,                   -- idempotency key, via usage_request_ids
  public_model text not null,
  provider_model text,
  deployment_id uuid,
  capability text not null,
  status text not null,                       -- ok | error | cancelled
  http_status int,
  usage_source text not null,                 -- provider | estimated
  input_tokens bigint,
  output_tokens bigint,
  cache_read_tokens bigint,
  cache_write_tokens bigint,
  cost_micro_usd bigint,
  latency_ms int,
  ttfb_ms int,
  stream boolean not null,
  metrics jsonb not null default '{}',
  primary key (created_at, id)
) partition by range (created_at);

-- Truncated by the usage task at the start of each batch. Not a system of record.
-- Declared after usage_events because LIKE copies that column list.
create unlogged table usage_events_staging (
  like usage_events including defaults
);

create table request_metadata (
  created_at timestamptz not null,
  request_id uuid not null,
  org_id uuid not null,
  team_id uuid not null,
  project_id uuid not null,
  key_id bytea not null,
  protocol text not null,
  route text not null,
  public_model text,
  status text not null,
  http_status int,
  latency_ms int,
  ttfb_ms int,
  stream boolean not null,
  error_code text,
  body_object_key text,                       -- null unless the org opted in
  primary key (created_at, request_id)
) partition by range (created_at);

create table audit_events (
  id uuid primary key,
  org_id uuid not null,
  actor_user_id uuid,
  action text not null,
  target_type text not null,
  target_id text,                         -- uuid text, or base64 when the target is a key
  metadata jsonb not null default '{}',       -- no secrets, no prompts
  ip inet,
  created_at timestamptz not null
);
create index audit_events_org_created_idx on audit_events (org_id, created_at desc);
```

`usage_events` and `request_metadata` partitions for today and the next three days are created by the control plane at startup and every hour. The data plane does not create partitions. If tomorrow's partition is missing, the control plane pages `ih_partition_missing` and the usage task spills **metadata** to an encrypted file. It does not spill bodies.

`metrics` on events and rollups is one JSON object written from the `Usage` struct in the same statement as the dedicated token columns: `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `images`, `pixels`, `seconds`, `pages`, `characters`. New dimensions go inside `metrics` so the `COPY` column list does not change. The dedicated token columns stay so the queries, and the lease-task budget seed when Redis has answered and the key is absent, do not have to parse JSON. The writer fills both from the same struct. They are not updated independently. Rollup inserts add the bigint columns. The hourly job replaces the open minute and the previous hour, including `metrics`, by summing events.

There is no `prompt` column and no `response` column. Opt-in bodies are not a Postgres type. The data-plane usage task is the only body writer and the only data-plane Postgres writer. It redacts, encrypts with `snapshot_cek`, and PUTs to object storage. `body_object_key` is the reference. If object storage is not configured, the effective retention mode is `off` and the column stays null. Default is off.

### Retention

| Data | Default | Where it is enforced |
| --- | --- | --- |
| `usage_events` | 7 days | Drop partitions. Phase 11 job. |
| `usage_request_ids` | 7 days | Delete rows with `created_at` older than 7 days. Same Phase 11 job as `usage_events`. A spill older than this window is discarded, not inserted. |
| `request_metadata` | 7 days | Drop partitions. |
| Opt-in bodies | 7 days | Object-store lifecycle, same job deletes rows' objects first. |
| `usage_rollups` minute buckets | 90 days | Delete by `bucket_start`. |
| Daily rollups, materialized from minute buckets | 400 days | Phase 7 job. |
| `audit_events` | 400 days | Delete job. |
| Sessions | Idle 12 hours from `last_seen_at`, absolute 7 days, then a daily delete | |
| Snapshot revisions in Redis | Current blob only, plus last-known-good file on each node | Monotonic CAS. An older blob is not applied. |
| Redis RPM and TPM keys | 65 seconds, set only when the key has no TTL | Window id is `floor(unix/60)`. |
| Redis budget keys | End of the UTC period plus 48 hours, set only when the key has no TTL | The lease task uses the Redis counter when the key is present. It `SETNX`s from `usage_rollups` only after Redis has answered and the key is absent. Redis down does not open Postgres and does not mint a new allowance. Budgets fail closed once the reserved remainder is gone. |
| Usage spill file | Metadata only, encrypted, cap 256 MiB | Deleted after a successful drain. A spill older than the 7-day `usage_request_ids` window is discarded, not inserted. Not a body store. |

### What is not in Postgres

- Decrypted provider keys.
- Token buckets and circuit breakers.
- The hot copy of the allow-list. That is the snapshot.

### Migrations

Alembic, expand then contract. A migration that the data plane must understand (snapshot schema major bump) ships in a release where the data plane accepts both majors, then a later release stops writing the old major. Phase 5's initial migration is a single `0001_init.py` because there is no production data. Later phases add tables rather than rewriting `0001`.

### Key hierarchy for secrets

There is one schedule. It is specified under Snapshot key schedule and is not repeated as a second formula here. Both planes share `IH_MASTER_KEY`. There is no stored parent KEK.

- Credential at rest: `wrap_key = HKDF-SHA256(ikm=IH_MASTER_KEY, salt="ih-credential-v1", info="dek-wrap-v1", len=32)`. A random 32-byte DEK wraps the provider secret. AAD is `credential_id` and `org_id` as 16-byte big-endian UUIDs, concatenated, no length prefix and no hyphenated text.
- Snapshot at rest: `snapshot_cek = HKDF-SHA256(ikm=IH_MASTER_KEY, salt="ih-snapshot-v1", info="snapshot-cek-v1", len=32)`. The JSON inside the blob contains provider secrets in plaintext. The data plane does not unwrap DEKs. "Reject plaintext" applies to Redis bytes, the on-disk blob, and logs.

`KeyProvider` in Rust and the matching Python class have two methods: `wrap(dek)` and `unwrap(dek_wrapped)`. v1's implementation is `LocalMasterKey`. A `KmsKeyProvider` that calls a cloud KMS is the same trait and is not implemented in v1. Rotating the master key rewraps DEKs. It does not re-encrypt every provider secret. The snapshot key changes with the master key, so replicas must have the new key before the next publish. The runbook is: install the new key as `IH_MASTER_KEY_NEXT`, accept either key for unwrap, publish once, drop the old key.

Local master key handling: the compose file reads it from a file mode `0600`, not from a committed `.env`. Loss of the master key is loss of the stored provider secrets. There is no escrow in v1. Rotation, emergency revocation, crash dumps, and backup are the procedures in Credential operations. Every data-plane replica holds every provider secret from the snapshot in memory. That blast radius is accepted for this single-company self-host and is the reason multi-tenant SaaS is a different design.

### Volume math

Design point for capacity planning, not a promise of traffic: 200 RPS average per node, 3 nodes, 600 RPS.

- Request metadata at ~250 bytes plus indexes is on the order of 13 GB/day before compression. At 7-day retention that is a large but operable partitioned table on a dedicated Postgres, and it is too large for the same small Postgres an idle lab uses.
- Minute rollups are one row per key per model per minute. 1,000 active keys × 1,440 minutes is about 1.4 million rows/day, which is the table the console queries.
- `usage_request_ids` is one primary-key row per request. At 600 RPS that is about 52 million new rows per day. The Phase 11 job deletes rows older than 7 days, the same window as `usage_events`.
- The console's default usage page reads rollups, not events.
- `request_metadata` writes are enabled by default at low volume and may be sampled with `IH_REQUEST_LOG_SAMPLE` (default `1.0`) when an operator is about to fall over. Sampling does not affect rollups. Rollups stay exact.
- We do not add ClickHouse in v1. TensorZero and Helicone use it because their product is the log. Ours is the gateway. Revisit only if the 7-day metadata partition misses a query the console actually has.

## Alternatives considered

### Alt A — FastAPI as the HTTP edge, PyO3 for the Rust core, every request

The client connects to uvicorn. FastAPI authenticates or, in the most generous reading, immediately hands the ASGI receive/send pair into a PyO3 extension that does the real work.

What it costs, without needing a benchmark we have not run:

- A FastAPI or Starlette request still enters the Python event loop. A no-op ASGI handler on a quiet machine is often already in the 0.5–2 ms range at modest concurrency, and the tail moves with GC and scheduling. That spends the entire p50 budget before Rust runs.
- Crossing into PyO3 with the GIL released, copying the body into a Rust buffer, and calling back into Python to write the response is a second schedule plus a copy.
- Any middleware a Python developer adds later (CORS, access log, `BaseHTTPMiddleware`) can buffer the streaming body. That bug will look like an application bug and it will be a latency bug.
- LiteLLM's November 2026 branch comparison (vendor claim: Python p50 79.3 ms versus Rust p50 0.9 ms at 50 RPS, 10k–50k token bodies, 16 GiB, peak Rust memory 357 MiB) is not a 1 KiB passthrough and is not the shipping binary. Their December 2026 town hall puts the shipping fast path at about 6 ms p50 and 8.5 ms p99 under a heavier load, and that path still forwards team, org, and project keys to Python. Those are vendor claims, not our measurements, and they are not the same experiment as the Phase 1 lab gate. They are still enough to reject a Python edge: a shipping number already around 6 ms does not leave room for a 1 ms p50 budget once a second runtime is added.

Rejected. PyO3 is allowed for offline tools. It is not allowed on the request path.

### Alt B — FastAPI edge reverse-proxies every inference call to Rust

Two processes, two parses, one extra loopback hop. A loopback HTTP round trip on a quiet host is often 100–300 µs and worse under load because it includes two schedulers. That is a large fraction of a 1 ms p50 budget, spent on a hop that does not authenticate, route, or meter. It also creates a failure mode where FastAPI is down and the data plane is healthy, or the reverse, and the client sees both. LiteLLM's Rust-first supervisor (public port in Rust, leftover routes forwarded to a private Python socket) is this pattern used as a migration. Their own write-up treats the forward as temporary ([Rust messages gateway](https://docs.litellm.ai/blog/rust-messages-native-gateway)). We are not migrating a Python proxy. We will not start with the temporary shape.

Rejected for inference. The control plane may call the data plane only for `POST /admin/drain` on the admin port during deploys, which is rare and not on the token path.

### Alt C — Rust for the control plane too

This would meet the latency goal and miss the stack constraint. It is also a worse control plane. The management API is dozens of CRUD routes, pydantic validation, OpenAPI, argon2 password checks, and later OIDC. FastAPI and authlib already do that. A Rust rewrite would spend the calendar of Phases 5 and 8 on framework work the hot path never notices, because a snapshot compile that takes 200 ms happens once per edit, not once per token. The control plane becomes a bottleneck only if we let it: the mitigation is one compiler leader and a monotonic publish, not a faster language. At the 50,000-key tested bound, compile time is a Phase 6 measurement with a 1 second budget. Missing that budget does not turn this plan into per-org snapshots. That isolation is the separate design in Open questions. We still do not rewrite the API in Rust.

Rejected as the primary design. A Rust control plane is a non-goal, not a backup plan.

### Alt D — Python for the data plane as well, LiteLLM-style

One language, the fastest way to a demo, and the architecture whose own maintainers are moving off the hot path. The November 2026 vendor comparison is a test branch on 10k–50k token bodies, not our 1 KiB gate: Python p50 79.3 ms / p99 1,587.8 ms against that branch's Rust path at 0.9 ms / 1.8 ms. The December 2026 town hall says the fast path that ships is about 6 ms p50 and 8.5 ms p99, and the 7 December post still forwards org, team, and project keys to Python. Even the more conservative shipping figure misses a 5 ms p99 budget, and a pure-Python data plane would be the slower of the two columns. Async spend logging, which LiteLLM already does, does not fix the event-loop cost of the request itself. We refuse Python on the hot path. We do not cite 0.9 ms as if we had already measured it on a 1 KiB mock.

Rejected.

### Same-family fallback versus translation

Considered and rejected for v1: on OpenAI 500, rewrite the body and call Anthropic. Translation loses `cache_control`, tool-call details, and any field we have not mapped, and it makes fallback latency include a full serde rebuild. Operators who want Claude as a backup of GPT create an explicit route whose targets are all OpenAI-compatible, or they send Anthropic traffic to `/v1/messages` with an Anthropic-family chain. Cross-family fallback is a later product, behind a separate adapter, and it is not allowed to become the default `prepare` path.

### ClickHouse or Kafka for usage

Considered and rejected for v1. A bounded channel plus Postgres `COPY` into a partition is enough at the design point, and it keeps the compose file to Postgres and Redis. Kafka is an extra cluster to operate for a stream that is already allowed to spill to a local file. Revisit if `ih_usage_dropped_total` or spill bytes show we cannot keep up. That is a measurement, not a Phase 7 dependency.

## Security and privacy

### Threat model

| Threat | Severity | Mitigation | Phase |
| --- | --- | --- | --- |
| Stolen virtual key used from anywhere | High | Show-once secret, SHA-256 of a 256-bit random secret, revoke, expiry, RPM/TPM. Constant-time compare. | 3, 5 |
| Attacker enumerates keys | Medium | Key id is 16 CSPRNG bytes, not a UUIDv7 timestamp. Lookup of an unknown id returns the same 401 as a bad secret. No list endpoint on the data plane. | 3 |
| Provider key read back from the API, a log, a panic, or an admin scrape | High | Write-only API. Ciphertext at rest. Encrypted snapshot. Redacted `Debug`. Logs, spans, panic messages, and admin bodies never include credential fields, `Authorization`, `cookie`, `ih_session`, or `IH_INTERNAL_TOKEN`. Core dumps are off. | 5, 6, 9, 10 |
| Revoked provider credential still served from memory or the last-known-good file | High | Credential delete skips the compile quiet period. The new snapshot omits the secret, the last-known-good file is overwritten, and a replica that does not advance is drained. The provider key is also revoked at the provider. | 5, 6 |
| Master-key file and the database backup stored together, or the key file lost with no separate copy | High | Split backup in Credential operations. No escrow in v1. Restoring Postgres without the same key does not recover provider secrets. | 0 |
| Snapshot in Redis leaked | High | AES-GCM blob. Redis requires AUTH and TLS. Compromise does not yield provider keys unless `IH_MASTER_KEY` is also leaked. | 6 |
| Older authentic snapshot written to Redis | High | Lua CAS on publish. Data plane applies only a strictly greater revision. Boot takes the max authentic revision among the private pull, Redis, and the last-known-good file. | 6 |
| Stale compile publishes a revoked key | High | Postgres `desired_revision` is the source. One compiler leader. Reconciler republishes when desired is ahead of published, including after a crash before `SET`. | 5, 6 |
| Custom base URL is a metadata address, including after the pool reconnects | High | SSRF checks below. The pool dials `pinned_addr` and does not resolve DNS. | 5, tested in 10 |
| Prompt stored by default, or written to the spill file | High | Bodies off by default. Opt-in requires object storage. Spill file is encrypted metadata only. | 7, 9 |
| Control-plane IDOR across orgs or teams | High | RBAC on every route. Matrix test plus separate cross-org and cross-team tests, both 403. | 5, tested in 10 |
| Data plane trusts any caller on the VPC for admin or for `/internal` | High | Admin port stays `127.0.0.1:8081` inside the gateway container. `/internal/snapshot` binds `0.0.0.0:8001` in the control container with no host-port publish, is not on the ingress, and is not on port 8000. Callers present `IH_INTERNAL_TOKEN`. | 1, 6 |
| Login attempts burn a CPU with argon2 | Medium | Control-plane Redis limits: 10 failures per IP per 5 minutes, 5 per email per 5 minutes. Not the data-plane bucket. | 5 |
| Bootstrap password collected from container logs | High | Written to `/var/lib/ih/bootstrap-password` mode `0600`. Not printed. Forced change on first login. | 5 |
| Client spoofs `X-Forwarded-For` to pass an IP allowlist | High | `IH_TRUSTED_PROXY_CIDRS`. Untrusted peers ignore the header. Header stripped before upstream. | 11 |
| Fallback storm against a sick provider | Medium | Attempt cap of 3, breaker, jitter, per-deployment inflight cap (default 256). 429 is not retried on the same deployment. | 4 |
| Usage of the master key from a shell history | Medium | File mode 0600, documented. Not printed in process listings if the operator uses the file form. Bootstrap docs forbid `-e IH_MASTER_KEY` in shared compose overrides that get committed. | 0 |
| TLS stripped on the public ingress | High | The ingress terminates TLS. Data-plane to upstream is HTTPS only, except `IH_ALLOW_INSECURE_UPSTREAM=1` which is refused unless the base URL host is loopback. Redis is `rediss://`. | 1, 5 |
| Denial of service by a huge body or a slow client | Medium | Body cap, header timeout, idle timeouts, max concurrent streams. Client backpressure buffer is 64 KiB. Retryable error bodies are capped at 256 KiB and are not a success-body buffer. | 1 |

We are not claiming SOC 2. Phase 11 adds OIDC, IP allowlists, and retention jobs, which are the controls an auditor would later sample. Certification is a company process, not a code phase.

### Virtual keys

Token, shown once:

```text
ihk_live_<keyid>_<secret>
ihk_test_<keyid>_<secret>
ihk_admin_<keyid>_<secret>
```

`keyid` is 16 CSPRNG bytes. `secret` is 32 CSPRNG bytes. Both are encoded base32 without padding in the token. The row stores the 16-byte id, not a UUIDv7. The prefix is derived from `projects.environment` for inference keys: `ihk_live_` is production, `ihk_test_` is development. `ihk_admin_` is a row in `admin_keys`, control plane only, and it is not an environment.

Storage: `secret_hash = SHA-256(secret)`. The secret is 256 bits from the OS CSPRNG, so a slow hash (bcrypt, argon2) would add milliseconds to every inference for no meaningful gain. Argon2id is used for **passwords**, which are low entropy, and only on the control plane, with `m=19456` KiB, `t=2`, `p=1`. The data plane compares hashes with `subtle::ConstantTimeEq`. A mismatch and a missing key take the same code path and the same 401 body.

The create response contains `token` once. `GET` returns `id`, `name`, `prefix`, `expires_at`, `model_allowlist`, `created_at`, `revoked_at`. It does not return `secret_hash` and it does not return an environment that could disagree with the project.

### SSRF

When an operator sets `base_url`, the control plane stores a normalized URL and a pin:

- Scheme must be `https`, unless the host is a loopback name and `IH_ALLOW_INSECURE_UPSTREAM=1`.
- Strip userinfo, query, and fragment before the row is stored. The stored `base_url` is scheme, host, port, and path only.
- Host parser accepts a DNS name, a canonical dotted-quad IPv4, or a canonical IPv6. It rejects leading-zero octal, hexadecimal literals, decimal-integer IPv4, and any other odd IP literal.
- Resolve the host at compile time. Reject if any answer is loopback, link-local, RFC1918, RFC4193, CGNAT (`100.64.0.0/10`), multicast, `169.254.169.254`, or an IPv4-mapped IPv6 address (`::ffff:169.254.169.254` and every other `::ffff:0:0/96` address). Mapping is rejected as a family, not only when the embedded IPv4 is on the list, because a mapped address is how a private IPv4 hides inside an AAAA.
- Persist one rejected-list-clean `SocketAddr` as `pinned_addr` and the hostname as `server_name`. If the host is already an IP literal, `server_name` is still that literal only when rustls can verify it; otherwise compile fails closed rather than setting `danger_accept_invalid_certs`. DNS names keep the hostname as `server_name`.
- The data-plane pool dials `pinned_addr`. rustls `ServerName` is `server_name`. The client resolver is not used. A reconnect uses the same pin until a newer snapshot swaps it.
- Re-resolve only when a snapshot is compiled or applied. Run the reject list on the new answers before the pin is swapped. Redirects are not followed.
- The same check runs at snapshot load, so a bad row that skipped the API still cannot be dialed.

Phase 10 does not stop at the checker function. It opens a real pooled connection, flips DNS for that hostname to `169.254.169.254`, and asserts the next request on the existing pool still dials the pinned address.

### IP allowlists

`IH_TRUSTED_PROXY_CIDRS` defaults to empty. Phase 11 enforces `projects.ip_allowlist` from the snapshot.

- If the TCP peer is outside the trusted set, the allowlist sees the peer and `X-Forwarded-For` is ignored.
- If the peer is inside the set, walk `X-Forwarded-For` from the right, skip hops that are in the trusted set, and use the first untrusted address. If the header is missing, use the peer and fail closed against a non-empty allowlist.
- Strip `X-Forwarded-For` before every upstream hop. It is not on the forwarded-header allowlist.
- Tests: a spoofed header from an untrusted peer does not change the address that is checked. A trusted peer that appends the real client address does.

An empty allowlist means allow all. A non-empty list that does not match is 403 in the route family's error shape.

### Request logging privacy

Default: store protocol, route, model, the `Usage` fields, latency, status, key id, project id, team id, org id, request id. Do not store the body. Postgres has no prompt column.

Opt-in is `organizations.request_body_retention = 'redacted'` **and** object storage configured. Otherwise the effective mode is `off`. The data-plane usage task is the only body writer. The request task enqueues bytes on the separate 32 MiB queue. The usage task redacts, encrypts with `snapshot_cek`, then PUTs. Redaction replaces the virtual key, every provider secret in the current snapshot for that org, and substrings matching `sk-` of length at least 20. It is not a DLP product. The console shows a body only to roles with `request.read`. Turning the flag back to `off` stops new writes. The retention job deletes existing objects within 24 hours, and an operator can run it immediately. The spill file is not a body store. A test pauses Postgres under opt-in and asserts the spill file does not contain the fixture prompt.

### Internal authentication

| Caller | Credential | Accepted by |
| --- | --- | --- |
| Inference client | `ihk_live_` or `ihk_test_` | Data plane public port only |
| Console | Session cookie (SHA-256 at rest) plus CSRF header | Control plane public port only |
| Automation | `ihk_admin_` from `admin_keys` | Control plane public port only |
| Data plane background pull | `IH_INTERNAL_TOKEN`, 32 CSPRNG bytes, `subtle` compare, redacted in every logger | `GET http://ih-control:8001/internal/snapshot`. Control container binds `0.0.0.0:8001`. No host-port publish. Not on port 8000. |
| Metrics scraper | Loopback, or `IH_ADMIN_TOKEN` (same generation and compare rules) if the admin port is not loopback | Admin port only |

The data plane does not accept the session cookie. The control plane does not accept inference keys. Sharing one key across both planes is a bug the prefix check exists to prevent. Redis in compose sets `requirepass` and TLS (`rediss://`). There is no unauthenticated Redis in the documented deploy.

### Credential operations

These procedures are the v1 runbook. Phase 0 copies them into `docs/runbooks/credentials.md` and does not add steps. `KeyProvider` stays `wrap` and `unwrap`. v1's implementation remains `LocalMasterKey`. A cloud KMS client is a later implementation of that trait, not a Phase 5 requirement. A file-backed master key is the first self-host. It is not sufficient for every later enterprise deployment.

**Rotation, independent of the application image.** Install the new 32-byte key as `IH_MASTER_KEY_NEXT` on every control-plane process and every data-plane process before the next publish. Both keys unwrap. Publish one snapshot. A replica that has only the old key rejects the new blob, keeps its previous snapshot, and does not serve a half-rotated credential. Drop the old key only after every replica's `ih_snapshot_revision` equals the published revision. Rotation rewraps DEKs. It does not re-encrypt each provider secret. Changing the key file does not require a new build.

**Emergency revocation of a provider credential.**

1. Revoke the key at the provider. The gateway cannot invalidate a secret the provider still accepts on a replica that has not caught up.
2. `DELETE /api/v1/credentials/{credential_id}` after any deployment that references it is removed or repointed. The delete bumps `desired_revision` in that transaction. The compiler skips the 200 ms quiet period for this revision.
3. The published snapshot omits that credential. Each data plane applies it on the next pull or notify, swaps the `Arc`, and overwrites the last-known-good file with the new blob. A request that already holds the previous `Arc` may finish that attempt. A request that starts after the swap does not see the secret.
4. If `ih_snapshot_revision` on a replica is still the old revision 10 seconds after the publish, drain that replica (`POST /admin/drain`) or restart it. Do not leave it on the old file.
5. Redis holds only the new blob, because the Lua CAS replaces `ih:snapshot:current` when the revision is greater. An operator with Redis access who writes the old blob back does not roll the fleet backward. The data plane ignores a revision it has already passed.

**Diagnostics.** Types that hold a provider secret, a DEK, the master key, a virtual-key secret, a session cookie, `IH_INTERNAL_TOKEN`, or `IH_ADMIN_TOKEN` do not print those bytes in `Debug` or `Display`. Panic messages interpolate ids and status codes, not secret strings. `RUST_BACKTRACE` is safe only because those strings are not in the panic payload. `/metrics`, `/readyz`, and `/admin/drain` return counters, revisions, and status text. They do not return snapshot JSON, credentials, or the master key. Logs and spans keep the denylist in Observability.

**Core dumps.** Before it loads a snapshot, `ih-gateway` sets `RLIMIT_CORE` to 0. A core file would contain every provider secret in the decrypted snapshot, and v1 does not scrub one. `IH_ALLOW_CORE_DUMPS=1` skips the limit for a private debug host. The startup log then records one line that a dump will contain provider secrets, and that line does not contain a secret. The default is off. Compose does not set the flag.

**Backup and restore.**

- Back up Postgres and back up the master-key file as two separate secrets. The key file is mode `0600`. It is not in the database dump, not in the same object bucket as that dump, and not in git. Compose reads it from the file, not from a committed `.env`.
- Restore the key file first, then Postgres, then the control plane. The compiler republishes. Gateways pull. A gateway started with a different key rejects the blob and keeps its last-known-good file, or exits non-zero if it has none. Do not generate a fresh key to "unwedge" an old database.
- Loss of the master key, with no offline copy, is loss of the stored provider secrets. There is no escrow in v1. Create a new key file and new provider credentials. Virtual keys, org structure, and usage rows are not encrypted with the master key and remain. Credential ciphertext rows stay unreadable.
- `IH_MASTER_KEY_NEXT` during rotation is backed up with the same split as the current key, and the old key is kept until the fleet metric shows the new revision.

**Snapshot pull residual.** A fresh replica, with an empty last-known-good file, while the control plane is down, can still be fed an older authentic Redis blob, because boot then has only Redis to read. The reconciler removes that window once the control plane answers. The test writes an older authentic blob to Redis while the control plane is up and asserts a new process stays on the higher revision fetched from `http://ih-control:8001/internal/snapshot`. The gateway does not dial `127.0.0.1:8001`. The same test asserts port 8000 has no `/internal/snapshot`.

## Observability

Logs are JSON to stdout. Every line from the data plane includes `request_id`, `org_id`, `project_id`, `key_id`, `deployment_id`, `status`, and `latency_ms` when those exist. Logs, OTEL spans, panic payloads, and admin HTTP bodies do not include `authorization`, `x-api-key`, `cookie`, `ih_session`, `IH_INTERNAL_TOKEN`, the bootstrap password, provider secrets, the master key, or bodies. `upstream` metric labels are the deployment id, not a URL that could carry a query string. Level default `info`. `ih_gateway=debug` may log upstream status and byte counts, still not bodies or secrets. A Phase 9 test fails if any of those secrets appear in a log line or a span attribute. Phase 10 adds the panic string and the `/metrics` body.

Metrics on the admin port, Prometheus text. Names:

| Metric | Type | Labels |
| --- | --- | --- |
| `ih_overhead_header_to_upstream_seconds` | histogram | `route` |
| `ih_ttfb_seconds` | histogram | `route`, `upstream` |
| `ih_request_duration_seconds` | histogram | `route`, `status` |
| `ih_inflight_requests` | gauge | |
| `ih_upstream_pool_idle` | gauge | `deployment_id` |
| `ih_rate_limit_denied_total` | counter | `scope`, `dimension` |
| `ih_budget_denied_total` | counter | `scope` |
| `ih_circuit_open` | gauge | `deployment_id` |
| `ih_snapshot_revision` | gauge | |
| `ih_snapshot_age_seconds` | gauge | |
| `ih_snapshot_rejected_total` | counter | |
| `ih_usage_dropped_total` | counter | |
| `ih_usage_spill_bytes` | gauge | |
| `ih_usage_spill_total` | counter | |
| `ih_lease_degraded` | gauge | |
| `ih_lease_reconcile_dropped_total` | counter | |
| `ih_tpm_overshoot_total` | counter | |
| `ih_partition_missing` | gauge | |
| `ih_circuit_forced_total` | counter | |

Traces: OpenTelemetry OTLP, **off** unless `IH_OTEL_ENDPOINT` is set. Span per request with the same ids as the logs. The span does not contain the prompt. Child span for the upstream attempt. Phase 9 wires this. The histogram above exists from Phase 1, because the latency gate needs it.

Alerts worth paging on, to be wired by the operator in whatever they already run. We do not ship an alert manager.

| Condition | Why |
| --- | --- |
| `ih_snapshot_age_seconds > 60` for 5 minutes | Replicas are serving stale policy. |
| `ih_lease_degraded` is 1 for 1 minute | New leases are not being granted. Budgets fail closed once the reserved remainder is gone. With more than one replica, RPM and TPM stop at the last grant. |
| `ih_usage_dropped_total` increasing | Billing data is being lost. |
| `ih_partition_missing` is 1 | Tomorrow's usage partition was not pre-created. |
| `ih_overhead_header_to_upstream_seconds` p99 > 5 ms for 10 minutes | The hot path has regressed. |
| 5xx ratio > 1% for 5 minutes, excluding 429 | Upstream or gateway faults. |
| Process RSS > 1 GiB | Leak or an unexpected body buffer. |

The data plane exports `ih_snapshot_revision`. The control plane logs the revision it published. The console settings page, Phase 9, shows both when the control plane has seen a recent admin scrape. Until then, operators compare the metric to the audit row `snapshot.published`.

## Rollout

This is a new system. There is no existing traffic to migrate.

1. **Phase 1–4** run as a single binary with a file or env config. No control plane. Useful to the team, not to a tenant.
2. **Phase 5–6** turn on the control plane. The data plane refuses to boot against a snapshot major it does not know. Compose starts Postgres, Redis, control, gateway, in that order, with healthchecks.
3. **Feature flags**, all defaulted to the safe side:
   - `IH_REQUEST_BODY_RETENTION` is not a flag. It is the org column, default `off`.
   - `IH_OTEL_ENDPOINT` unset means no traces.
   - `IH_ALLOW_INSECURE_UPSTREAM` default off.
   - `IH_REQUEST_LOG_SAMPLE` default `1.0`.
   - OIDC is off until an org has an IdP row (Phase 11). Password login remains available unless the org sets `sso_required`, which does not exist until Phase 11.
4. **Staged tenant rollout:** one org, one project, one key, shadow traffic (client sends a copy, not the only copy) until the overhead histograms match the lab gate on real body sizes. Then primary traffic.
5. **Rollback:** keep the previous data-plane image. Snapshot revisions are monotonic; a rolled-back binary that does not understand a new major keeps its last-known-good file and will refuse a newer blob rather than crash in the request path. Database migrations that cannot roll back are expand-only during the release. The contract migration is a later release.
6. **Config push safety:** the compiler leader waits 200 ms of quiet, reads committed rows from Postgres, encrypts, and publishes with the Lua CAS. A credential delete skips that wait. A bad compile does not publish and does not clear the previous Redis key. A compile of revision N that finishes after N+1 does not replace N+1. The data plane never receives a partial snapshot.

There is no blue-green requirement beyond "two replicas behind an L4 balancer". `IH_REPLICA_COUNT` is the autoscaler maximum those replicas will not exceed. Draining is `POST /admin/drain`: stop accepting, wait up to 30 seconds for inflight streams, then flush the usage channel and the spill file before exit.

## Implementation phases

Each phase lists what is deliberately not built. A phase that starts early work from a later phase has failed its scope check, even if the tests pass.

### Phase 0 — Repository, CI, threat model, ADRs, contracts

**Why now.** Everything else needs a place to land and a gate that runs. The snapshot schema has to exist before Rust and Python grow separate types.

**In scope.** Workspace, empty crates that compile, FastAPI app that serves `GET /api/v1/healthz`, Vite app that renders a placeholder, compose file that boots Postgres and Redis and both processes, CI, ADRs 0001 (split plane), 0002 (hyper), 0003 (same-family fallback), `docs/threat-model.md` with the table in Security, `docs/runbooks/credentials.md` with the procedures in Credential operations and no extra steps, `contracts/snapshot.schema.json` plus `minimal.json`, codegen wired, fixture directory layout.

**Out of scope.** Any inference route. Any table besides what compose needs to start Postgres (no application migration yet). Console pages. Auth.

**Paths.** The tree under Repo layout. `crates/ih-providers-anthropic` may be a stub with no routes. `crates/ih-load` is a stub binary.

**Interfaces.** `GET /healthz` on both processes returns `{"status":"ok"}`. Snapshot schema version `1.0` with the field-by-field object in Snapshot JSON. Credentials inside that JSON are plaintext provider secrets, and they exist only as ciphertext of the whole blob on disk and in Redis. Compose starts Redis with `requirepass` and TLS. `IH_MASTER_KEY` is read from a mode-0600 file.

**Data model.** None applied. The schema document describes the JSON snapshot, not the tables.

**Test bar.**

- `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace` pass. Tests at this phase are schema fixture tests only.
- `ruff check` and `pytest` pass. Pytest hits the FastAPI health route with `httpx`.
- `npm ci && npx tsc --noEmit` pass in `apps/console`.
- `schema-drift` regenerates Rust and Python types and `git diff --exit-code` is clean.
- `minimal.json` validates.
- CI workflow file exists and is the thing that runs the above.

**Performance check.** None. The hot path does not exist. Do not add a benchmark that is theater.

**Exit.** A new clone, with Rust stable, Python 3.12, and Node 22, passes CI. Compose brings up Postgres and Redis. ADRs are merged as Accepted.

**Size.** S. Slips if codegen tooling fights the JSON Schema dialect. If `typify` cannot express a field we need, hand-write the Rust type and generate a compatibility test instead, and record that in ADR 0004 rather than blocking the phase on a generator.

### Phase 1 — Rust data plane, one upstream, OpenAI chat, mock, latency gate

**Why now.** The overhead budget is either real or it is not. Find out before building policy.

**In scope.**

- Hyper accept loop, exact router, header and body limits, request id (`x-request-id` if it matches `[A-Za-z0-9_-]{1,128}`, else UUIDv7).
- `POST /v1/chat/completions` stream and non-stream to one OpenAI-compatible upstream from env: `IH_UPSTREAM_BASE_URL`, `IH_UPSTREAM_API_KEY`, optional `IH_GATEWAY_KEY`.
- Body scan as specified. Original bytes forwarded. No model rewrite yet.
- Client disconnect aborts upstream.
- Mock upstream crate `crates/ih-mock`, used only from tests: scripted status, scripted SSE, stall before headers, error after the first chunk, usage chunk, records the instant request headers arrived.
- `crates/ih-load` drives the gate.
- Histograms `ih_overhead_header_to_upstream_seconds` and `ih_ttfb_seconds`.
- Bench mode: `IH_BENCH_OPEN=1` on a loopback bind builds a synthetic snapshot from `IH_UPSTREAM_*` and is then ready. It disables client auth. A non-loopback bind with that variable set refuses to boot.

**Out of scope.** Anthropic. Embeddings. Virtual keys from a file. Retries. Fallbacks. More than one upstream. Postgres. Redis. Control plane changes beyond what Phase 0 already has. Usage persistence.

**Components.** `crates/ih-gateway/src/{main.rs,server.rs,router.rs,metrics.rs}`, `crates/ih-gateway/src/routes/chat.rs`, `crates/ih-core/src/{scan.rs,error.rs,limits.rs}`, `crates/ih-providers-openai/src/forward.rs`, `crates/ih-mock`, `crates/ih-load`.

**Interfaces.** The chat route above. Env vars listed here. Admin `GET /metrics`, `GET /healthz` (process up), and `GET /readyz`. Ready is 200 only when a snapshot of a known major is loaded. In this phase that snapshot is the synthetic one `IH_BENCH_OPEN` builds. Configuring an upstream host without that snapshot is not ready.

**Data model.** None.

**Test bar.**

- Unit: `scan()` of a body whose `messages` string is 100 KB allocates less than 8 KiB under a counting allocator, and `model` points inside the input buffer. Wrong JSON types and a non-object body are 400 in the OpenAI error shape. `Content-Encoding: gzip` is 415. Request id validation. Bench mode refuses a non-loopback bind. A process with no snapshot returns 503 from `readyz`.
- Contract: `contracts/fixtures/openai/chat_non_stream.json` and `chat_stream_basic.sse` are original short fixtures, not pasted documentation. The mock replays them. The gateway test asserts byte-identical response for the non-stream case and byte-identical SSE frames for the stream case when the upstream is the mock.
- Integration: stall past the TTFB timeout yields 504 and no upstream leak (mock sees the disconnect). Error after the first SSE chunk is forwarded, not retried (retry logic is not implemented; the test locks the "we already sent bytes" behavior). Client abort is observed by the mock within 1 second.
- Load, CI smoke: `ih-load` at 300 RPS for 15 seconds, 1 KiB, mock, in-process p99 < 15 ms, zero 5xx.
- Load, lab gate (not CI): 5,000 RPS for 60 seconds on 4 vCPU, success ≥ 99.9%, in-process header overhead p50 < 1 ms and p99 < 5 ms, external TTFB added delay p50 < 1 ms and p99 < 5 ms against the mock's direct baseline. 1,000 concurrent streams, 30 seconds, RSS growth < 150 MiB, mock reports zero surviving upstreams after the clients drop. Idle RSS < 40 MiB.
- The lab result is written to `docs/perf/phase1.md` with hardware, commit, and the histogram. A phase without that file is not done. The file records the measurement. It does not lower the gate.

**Performance check.** This is the phase that creates the gate. If the lab gate misses, we do not proceed to Phase 2 and we do not relax the gate in the same pull request that misses it. We fix the hot path or we amend this document with the reason and a new number.

**Exit.** Lab gate recorded in `docs/perf/phase1.md`. CI smoke green. A curl through the gateway to a real OpenAI key works for one non-stream and one stream call (manual, not CI, no secret in CI). The harness pull request merges on the CI smoke and does not wait for the lab host. Phase 2 does not start until `docs/perf/phase1.md` exists.

**Size.** L. Slips if HTTP/2 pool behavior or SSE framing takes longer than the route handler. Slip the pool to HTTP/1.1 only rather than slipping the latency measurement. HTTP/2 can follow in Phase 4 if it is the thing that is late, and the document's pool section is then "HTTP/1.1 until Phase 4". Do not slip by parsing JSON into `serde_json::Value`.

### Phase 2 — Anthropic Messages, shared trait, errors, cancellation

**Why now.** The second family forces the adapter trait while there is still only one deployment per process. Doing it after the policy engine exists means the trait is designed around policy instead of around bytes.

**In scope.** `ProviderAdapter` moved to `ih-core`. OpenAI forward moved behind it. `POST /v1/messages` stream and non-stream. `POST /v1/messages/count_tokens` pass-through. `POST /v1/messages/batches` returns 501. Gateway-generated errors use the Anthropic shape on these routes. Mid-stream `event: error`. Cancellation identical to Phase 1. Default `anthropic-version` behavior.

**Out of scope.** Model list. Embeddings. Cross-family translation. Retries.

**Interfaces.** The routes above. Trait as in Proposed design.

**Data model.** None.

**Test bar.**

- Unit: family dispatch table, including the batches 501 and the models-list rule (models route can return 404 until Phase 3, but the discriminator test is already pinned).
- Contract: original fixtures `contracts/fixtures/anthropic/messages_non_stream.json`, `messages_stream_basic.sse` (contains `message_start`, one text delta, `message_delta` with cumulative `output_tokens`, `message_stop`), `count_tokens.json`. Byte-identical replay through the gateway.
- Integration: client abort during a messages stream. Upstream 400 is passed through unchanged, not wrapped a second time. Missing `anthropic-version` causes the gateway to set the default, asserted by the mock.
- The Phase 1 lab gate is re-run on `/v1/chat/completions` and must still pass. A messages stream smoke (100 concurrent, not the full lab) is added to CI.

**Performance check.** Re-run the Phase 1 lab gate. Anthropic must not have added a framework.

**Exit.** Both families replay fixtures. Chat lab gate still holds.

**Size.** M. Slips if we start translating content blocks. We do not. Pass-through only.

### Phase 3 — Embeddings, model list, static virtual keys

**Why now.** Callers need a key and a model list before routing policy is interesting. A static file keeps this off the control plane's critical path.

**In scope.** `POST /v1/embeddings`. `GET /v1/models` and `GET /v1/models/{id}` from the snapshot file, shapes per the dispatch rules, filtered by the key allow-list. Virtual keys loaded from `IH_SNAPSHOT_PATH` (plaintext file allowed only when `IH_SNAPSHOT_DEV=1` and the file mode is `0600`). Same token format and hash compare as the final design. One org, one team, one project in the fixture file.

**Out of scope.** The control plane writing that file. Rate limits. Multiple weighted targets. A UI.

**Data model.** No Postgres. The JSON snapshot gains `keys[]` with `secret_hash`, `model_allowlist`, `expires_at`.

**Test bar.**

- Unit: hash compare, expired key, allow-list deny, OpenAI versus Anthropic model document shape.
- Contract: embeddings fixture, models list fixture for both shapes.
- Integration: wrong secret and unknown key return byte-identical 401 bodies. A key cannot call a model outside its list.
- Phase 1 smoke still passes with auth enabled (the load generator sends a key).

**Performance check.** CI smoke with auth on. Lab gate re-run once. Auth of a 256-bit SHA-256 must not move p99 across 5 ms. If it does, the implementation is wrong, not the budget.

**Exit.** A process started with a file serves chat, messages, embeddings, and a filtered model list, with no Python process running.

**Size.** M.

### Phase 4 — Routing policy

**Why now.** Retries and fallbacks are the first feature that can violate the "no double send" rule. Isolate them before budgets exist to hide the cost.

**In scope.** Priority and weighted selection. Per-try and total timeouts from the snapshot. Retry and fallback rules exactly as specified, including the attempt cap of 3. Circuit breaker. Per-deployment inflight cap. Model splice when `provider_model` differs from `public_model`, with `Content-Length` recomputed. There is no same-length in-place patch.

**Out of scope.** Cross-family targets. A route that mixes families fails snapshot compile and the previous snapshot stays loaded. The target is not dropped and the rest of the route is not published. Redis breakers. Adaptive routing based on latency. Semantic cache.

**Data model.** Snapshot gains `routes[]` and `deployments[]`. Still a file.

**Test bar.**

- Unit: weighted selection over 10,000 draws lands within 2% of the configured weights. Attempt cap. The attempt commits when the first byte of the status line is written. Open breaker skipped, forced probe when all are open. A retryable error body larger than 256 KiB commits instead of retrying. 429 does not select the same deployment again.
- Integration against the mock: 503 then success retries once and the client sees one body. 200 stream that errors after the first SSE byte does not open a second upstream. Timeout before headers falls back to the second deployment. A route that lists an Anthropic deployment under an OpenAI public model fails to load and leaves the previous snapshot in place. Upstream `Host` and `:authority` are the pinned hostname. After a model splice, `Content-Length` matches the written buffer.
- Load: CI smoke unchanged. 100 concurrent streams that error after the first SSE byte open zero additional upstream connections.

**Performance check.** The no-retry path (healthy mock) must still meet the CI smoke. The lab gate is re-run and recorded as `docs/perf/phase4.md`. Retries are not part of the 5,000 RPS number; that number stays a healthy-upstream number.

**Exit.** The failure-mode tests pass and the healthy-path lab gate still holds.

**Size.** L. Slips if HTTP/2 was deferred from Phase 1; this phase then includes it or explicitly documents HTTP/1.1 as the v1 pool. Do not slip by adding a fifth attempt.

### Phase 5 — FastAPI control plane

**Why now.** The file-based gateway works. Tenants need to edit it without a deploy.

**In scope.** Alembic `0001_init` with the tables through `price_table`, including `admin_keys`, `invitations`, `snapshot_state`, composite foreign keys on `virtual_keys`, and `deploy/prices.seed.json` loaded with `source = 'seed'`. Bootstrap owner from `IH_BOOTSTRAP_ADMIN_EMAIL`. The password is written to `/var/lib/ih/bootstrap-password` mode `0600`, not printed, and `must_change_password` is set. Sessions store SHA-256 of a 32-byte cookie, with `last_seen_at` and `absolute_expires_at`. Login rate limit. Argon2id `m=19456` KiB, `t=2`, `p=1`. CSRF. CSP. No CORS headers. The RBAC dependency. The routes in the control-plane table except usage, audit, and request queries (those return 501 until their phases): deployments, team members, invitations, prices, budgets, rate limits, and admin keys. Virtual key create/revoke with 16-byte CSPRNG ids and a prefix derived only from `projects.environment`. Credential create with the credential HKDF schedule. One compiler leader, quiet period 200 ms, except a credential delete, which compiles on the next wake. Compile from Postgres, Lua CAS publish. SSRF normalization and pin. IP allowlist column exists. Enforcement is Phase 11.

**Out of scope.** The data plane consuming the snapshot (Phase 6). OIDC. The console beyond a health placeholder. Usage queries. Audit queries (write the rows now, read them in Phase 9). IP allowlists.

**Interfaces.** The `/api/v1` table, minus the three read APIs that 501.

**Data model.** The SQL in Data model, excluding `usage_*`, `request_metadata`, and `audit_events` reads. `audit_events` **table is created here** and written on every mutation, so Phase 9 does not discover it has no history. That is a write path only.

**Test bar.**

- Unit: envelope encrypt/decrypt round trip with the 32-byte UUID AAD. Wrapped DEK does not contain the plaintext. API JSON for a credential does not contain `ciphertext`, `nonce`, `dek_wrapped`, or the secret. SSRF rejects `http://169.254.169.254/`, `http://127.0.0.1/` with the insecure flag off, a host that resolves to `10.0.0.1`, `::ffff:169.254.169.254`, a leading-zero IPv4 literal, and a `base_url` whose userinfo or query survives normalization. Argon2 parameters are the ones in this phase. The bootstrap file is mode `0600` and the password string is absent from captured stdout.
- Integration: pytest against Postgres. Create org → team → project → key, assert plaintext appears once, second GET does not contain it, `id` is 16 bytes, prefix matches `projects.environment`, and there is no second environment column to disagree. Inserting a virtual key whose org or team does not match the project fails the foreign key. Admin key create returns `ihk_admin_` once. That key is rejected on the data plane `/v1` once Phase 6 exists, and an inference key is rejected on `/api` in this phase. Invitation accept is the only way to create the second user. RBAC: one test per `no` cell, expecting 403, plus a cross-org test and a cross-team test (developer in team A calls team B's project URL, 403). A developer `PUT` of a production route is 403. Last-owner delete fails. An admin key's `DELETE` of the org is 403.
- Snapshot test: a slow compile of revision N that finishes after N+1 does not replace the Redis blob. Killing the leader after the Postgres commit and before `SET`, then starting it again, publishes the revoke with no further user write. The file on disk validates against `snapshot.schema.json`. Decrypted JSON contains the provider secret. The Redis bytes do not. A credential delete does not wait out the 200 ms quiet period. A route edit still does. Python `repr` of a credential does not contain the secret.
- `ruff`, `pytest`, OpenAPI drift check.

**Performance check.** None on the hot path. A compile of 10,000 keys is timed once and recorded. Budget 1 second. A miss is fixed here or the bound is lowered in this document with the measured number. It is not ignored.

**Exit.** An operator can create a key and a credential with curl and produce an encrypted snapshot. The data plane is still on its file. CI RBAC matrix is green.

**Size.** L. Slips if we build the console in the same phase. Do not.

### Phase 6 — Data plane consumes the snapshot; local limits

**Why now.** This is the moment the two planes become one product. Rate limits come with it because a live key without a limit is not enterprise-shaped, and the limit code must be in place before usage numbers tempt anyone to enforce limits in Postgres.

**In scope.** Load encrypted snapshot, `ArcSwap`, pub/sub, background pull of `http://ih-control:8001/internal/snapshot`, last-known-good file. Reject unknown majors. RPM, TPM, and budget leases as specified, including the Redis-unavailable matrix. The Redis lease task is implemented and covered by tests. Single-node compose does not require Redis to be up for RPM and TPM. `max_concurrent` per process. 429 bodies. `RLIMIT_CORE` is 0 unless `IH_ALLOW_CORE_DUMPS=1`. Secret-bearing types redact `Debug`. The `usage_rollups` seed query is not in this phase.

**Out of scope.** Usage writes to Postgres. The lease task's read of `usage_rollups` (Phase 7). The console. A three-node soak (Phase 10). The two-process Redis-down cases in the matrix are in this phase.

**Data model.** No new tables. Snapshot schema minor bump if Phase 5's JSON was short a field. Major stays 1.

**Test bar.**

- Unit: integer lease math, no `f64`. TPM estimate above the limit is 429 and is not clamped. Deny when the local lease is empty even if a fake Redis would have said yes (the request task must not call the fake). Lock order is org, then team, then project, then key.
- Integration: control plane writes a snapshot, gateway loads it, a revoked key stops working within 5 seconds without a gateway restart. A publish with a bad tag is rejected and the previous revision still serves. `readyz` is 503 until that snapshot is loaded. Restart test: Redis stays up. Spend 9_000_000 micro-USD of a 10_000_000 daily budget, kill the process, the next request observes 1_000_000 remaining on the Redis counter. The test does not read `usage_rollups`. Two-node test: a refund on node A increases what node B can admit. An older authentic blob written to Redis does not replace a higher revision fetched from `http://ih-control:8001/internal/snapshot`. The gateway does not dial `127.0.0.1:8001`. `IH_REPLICA_COUNT` is read from the environment. The test sets it to 2 and checks the lease size.
- Redis-down matrix: two processes, `IH_REPLICA_COUNT=2`, 60 RPM. After each holds one grant, stop Redis. Each admits only that grant's remainder, then 429, and the combined admits after the stop are not 120. `IH_REPLICA_COUNT=1` admits the full RPM locally. A budget with an empty remainder returns `budget_exceeded` on one process and on two, and the lease task does not open Postgres. On Redis recovery the single-node RPM key shows those admits, and the budget counter is not lower than it was at the stop. `Debug` of a loaded credential does not contain the fixture secret. Without `IH_ALLOW_CORE_DUMPS`, the process core limit is 0.
- Credential delete: the following snapshot omits the secret, the rewritten last-known-good file does not contain it, and a request that starts after the swap does not send the old provider key. The compiler does not apply the 200 ms quiet wait to that delete.
- Contract: 429 body fixtures for both families.
- The CI smoke runs against a snapshot with 1,000 keys and a rate limit high enough not to fire, and still meets p99 < 15 ms.

**Performance check.** Lab gate repeated as `docs/perf/phase6.md` at 2,000 RPS with 1,000 keys and limits configured above the offered load. Target p99 overhead < 5 ms. This is not yet the Phase 10 number; it is an early look. A miss blocks the phase.

**Exit.** Restart-free revoke works. Limits deny without Redis on the request. Smoke passes.

**Size.** L. Slips if snapshot encryption interoperability between Python `cryptography` and Rust `aes-gcm` disagrees. Fix the bytes, do not fall back to plaintext Redis "temporarily".

### Phase 7 — Usage pipeline and query API

**Why now.** Metering before the console means the console has something to show, and the pipeline is proven without a UI papering over drops.

**In scope.** Bounded metadata channel, separate 32 MiB body queue that stays unused because retention is still off, `COPY` into session-local `usage_apply_batch`, insert through `usage_request_ids`, additive rollup deltas, `metrics` jsonb, partition pre-create for today and the next three days, encrypted metadata spill, drain flush, `GET /api/v1/orgs/{org_id}/usage`. The hourly job replaces the open minute and the previous hour from events. The lease-task budget seed lives here: when Redis has answered and the budget key is absent, read `sum(usage_rollups.cost_micro_usd)` for that scope and period and `SETNX`. When Redis is down, the lease task records `ih_lease_degraded`, does not open Postgres, and does not seed. Budget denies follow the Redis-unavailable matrix. The request task still never touches Postgres or Redis.

**Out of scope.** Request body capture. Per-request log API. The console charts. Exact provider invoices.

**Data model.** `usage_events`, `usage_rollups`, partitions.

**Test bar.**

- Unit: cost math from the price table, including cache tokens, integer micro-USD. Estimated versus provider `Usage`. `metrics` contains the nine fields. A second `COPY` of the same `request_id` does not change the rollup.
- Integration: 1,000 requests through the gateway produce rollup sums equal to the sum of the fixtures' usage, with Postgres artificially paused for 2 seconds during the run so the spill path executes, then catches up. The spill file decrypts to metadata and does not contain the fixture prompt. Zero requests fail because Postgres is paused. Deleting tomorrow's partition sets `ih_partition_missing` and spills instead of creating the partition from the data plane. `POST /admin/drain` flushes the channel and the spill file. A blocked lease task does not move request p99 by more than 1 ms. Redis answers and the budget key is missing: the lease task `SETNX`s the rollup sum. Redis is down: the lease task does not open Postgres and does not seed a budget. The request task still never awaits a pool.
- Query API: a project member cannot read another project's usage (403). Billing role receives cost and tokens and does not receive `request_id`.

**Performance check.** The CI smoke asserts `ih_usage_dropped_total == 0` and that p99 did not regress past 15 ms with the usage task running. The request task test asserts it never awaits a database pool (a blocked pool does not increase overhead p99 by more than 1 ms).

**Exit.** Rollups match. A dead database does not stall tokens.

**Size.** M.

### Phase 8 — React console

**Why now.** The API is complete enough to operate a tenant. Building UI earlier would have frozen the API by accident.

**In scope.** Login, org switcher, teams, projects, keys (show-once modal), providers, routes, limits, usage. The limits form labels max concurrent "per gateway process". The empty, loading, and error states in the IA table. Session cookie handling. No design-system work.

**Out of scope.** Logs and audit pages (Phase 9). OIDC buttons that do not work. User management beyond what the API already does, shown as a simple members table on the team page if `membership.manage` is held.

**Test bar.**

- `tsc --noEmit`, vitest for the show-once modal (the token is not in the DOM after close, and not in `localStorage` or `sessionStorage` at any point). The limits form's concurrent control includes the text "per gateway process".
- Playwright smoke, one flow: login, create team, create project, create key, see the token once, reload, token is gone, usage page loads empty without an error boundary crash.
- The console bundle is served by FastAPI at `/`. Cookie is same-origin. A test asserts the API rejects a request with no cookie.

**Performance check.** None.

**Exit.** The Playwright flow passes in CI against compose.

**Size.** L. Slips if we start visual polish. Cut polish, not the show-once guarantee.

### Phase 9 — Request metadata, audit read API, OpenTelemetry

**Why now.** Privacy defaults need to land before anyone "temporarily" logs a body to debug a route.

**In scope.** `request_metadata` writes from the usage task (sample rate honored). Audit read API. Console logs and audit pages. OTEL spans behind `IH_OTEL_ENDPOINT`. Opt-in redacted body upload to minio in compose. Default off, with a test that a stock org has zero objects.

**Out of scope.** A query language. Full-text search of prompts. Trace UI of our own (export only).

**Data model.** `request_metadata` partitions. `body_object_key`.

**Test bar.**

- Integration: default config, 100 requests, `request_metadata` rows exist, `body_object_key` is null, minio bucket is empty, logs from the gateway process do not contain the fixture prompt string. With object storage unconfigured and the org column set to `redacted`, the bucket stays empty and no body is queued.
- Opt-in test, object storage configured: body stored, fixture's fake `sk-` string of length at least 20 is `[redacted]` in the decrypted object, and the object on the wire is not plaintext. Pause Postgres during the same test: the spill file does not contain the fixture prompt.
- Audit: key create, key revoke, policy change, and login each produce a row. The row's `metadata` does not contain the token, the password, or the bootstrap password.
- OTEL and logs: with a collector in compose, one span per request. The span and the log line do not include the body, `authorization`, `x-api-key`, `cookie`, `ih_session`, or `IH_INTERNAL_TOKEN`.

**Performance check.** CI smoke with metadata writes on. Dropped-usage counter still zero at 300 RPS.

**Exit.** Privacy test green. Audit readable from the console.

**Size.** M.

### Phase 10 — Hardening

**Why now.** The product is feature-complete for text GA. This phase is only evidence.

**In scope.** Lab gates below. Soak 2 hours at 500 RPS with 200 concurrent streams, leak check (RSS slope and file descriptors). Graceful drain: inflight stream completes or hits the 30 second cap, then the usage channel and the spill file flush, new requests get connection refused on the public port. Hot reload during the soak (snapshot publish every 5 seconds) with zero 5xx attributable to reload. Security tests that run in CI, separate from the soak artifact. Mimalloc comparison, recorded, adopted only if it wins.

**Out of scope.** New features. Fixing a missed gate by editing the gate.

**Test bar.**

- Lab, 4 vCPU: 2,000 non-stream RPS for 60 seconds, 1,000 virtual keys, limits configured above the load, p99 in-process overhead < 5 ms, external TTFB p50 < 1 ms and p99 < 5 ms on the 1 KiB fixture. Record `docs/perf/phase10.md` including the 100 KiB and 1 MiB curves.
- 2,000 concurrent streams, then all clients disconnect, mock reports zero live upstreams within 2 seconds, gateway FD count returns to the pre-test baseline within 10 seconds.
- Soak: 2 hours, RSS growth < 50 MiB after the first 10 minutes, `ih_usage_dropped_total == 0`.
- Security, in CI, not inside the soak job: SSRF matrix (the Phase 5 cases plus a real pooled connection whose DNS answer flips to `169.254.169.254` after the pin is installed). Constant-time compare is a unit test that the function used is `subtle`, for virtual keys, `IH_INTERNAL_TOKEN`, and `IH_ADMIN_TOKEN`. RBAC matrix re-run, plus the cross-org and cross-team IDOR tests. Redis bytes, logs, a forced panic string, and a `/metrics` scrape that contain a plaintext provider secret are rejected. The decrypted JSON is allowed to contain it. Admin port on `0.0.0.0` without `IH_ADMIN_TOKEN` refuses to boot. Admin health stays on `127.0.0.1:8081` inside the gateway container. `GET /internal/snapshot` is absent on port 8000. An older authentic Redis blob does not roll a process backward while `http://ih-control:8001/internal/snapshot` serves a higher revision. The gateway does not dial `127.0.0.1:8001`. Compose publishes no host port for 8001.
- Chaos: kill Redis. Gateways keep serving the last snapshot, set `ih_lease_degraded`, and do not open Postgres. With `IH_REPLICA_COUNT` greater than 1, RPM admits stop at the remainder of the last grant. Budgets return `budget_exceeded` once that remainder is empty. When Redis returns, the lease task reconciles before it grants, and new snapshot publishes apply. Kill Postgres. Inference continues. Usage spills metadata. Postgres returns. Spill drains. Rollups catch up. The spill file from this run does not contain a prompt.

**Performance check.** The lab gate is the phase. `docs/perf/phase10.md` is the phase-exit artifact. It is not the pull request that adds the security tests.

**Exit.** `docs/perf/phase10.md` exists and the soak report is attached to it. The security tests are already in CI from their own pull request and do not wait on the soak. Text GA is the build that passed this phase.

**Size.** M of coding, L of calendar if the lab gate misses and the hot path needs work. The slip is a fix, not a feature cut. Do not cut the soak to make the date.

### Phase 11 — Enterprise identity

**Why now.** Password login is enough for a single operator. Companies ask for OIDC and retention next, after the gateway already works.

**In scope.** OIDC authorization code flow with PKCE against one issuer per org. Group-to-team mapping is **not** in this phase (that is SCIM, which is post-GA). IP allowlist column on projects, enforced in the data plane from the snapshot, no extra hop. Retention jobs for the tables in the retention table, including deleting `usage_request_ids` rows with `created_at` older than 7 days. A spill older than that window is discarded rather than inserted. `sso_required` org flag.

**Out of scope.** SAML. SCIM. Multi-IdP. Step-up auth. SOC 2 paperwork.

**Test bar.**

- Integration with a local OIDC stub: login, callback, session cookie, logout, disabled user rejected.
- IP allowlist: a project allowlist of `203.0.113.0/24` is 403 from another peer when `IH_TRUSTED_PROXY_CIDRS` is empty, even if `X-Forwarded-For` says `203.0.113.10`. When the peer is in the trusted set and appends `203.0.113.10`, the request is allowed. The upstream request has no `X-Forwarded-For`. Empty allowlist means allow. The test sets the peer on the hyper connection info. It does not need a raw socket.
- Retention: a partition older than 7 days is dropped by the job in a test that uses a clock override. The same job deletes `usage_request_ids` rows older than 7 days. A spill whose events are older than 7 days is not inserted.

**Performance check.** Allowlist check is a CIDR compare in memory. CI smoke must not regress. No separate lab gate.

**Exit.** OIDC login works against the stub. Retention job tested.

**Size.** M. Slips if SAML sneaks in. It stays out.

### Phase 12 — Modality extension spike

**Why now.** The last phase of the GA program proves that a new capability is an adapter and a catalog row, not a kernel change. We do that while the people who wrote the kernel are still here.

**In scope.** `Capability` enum already used by text is extended only if a variant is missing. `POST /v1/ocr` is registered and returns 501 with the neutral error body **after** auth, allow-list, and rate-limit checks, so a test can prove the kernel ran. Catalog rows can use `vision.ocr`. The console hides the route page's "test call" for capabilities whose only behavior is 501, and shows them as "not available". Reserved paths for images, audio, and video return 501 the same way, without auth bypass. A trait test double adapter is compiled and selected by a unit test, not exposed.

**Out of scope.** Any real image, OCR, or video provider. Pixels metering beyond a struct field that the 501 path does not fill.

**Test bar.**

- Unit: kernel pipeline order is authenticate, authorize capability, rate limit, then handler. A missing key never increments the rate-limit counter (assert the bucket). An authorized key with a zero RPM bucket is 429, not 501.
- Contract: 501 body fixture.
- Architecture test: the only crates that may register routes are `ih-gateway` (health and admin), `ih-providers-openai`, `ih-providers-anthropic`, `ih-providers-search`, and `ih-modalities-reserved`. `ih-gateway`'s dependency tree does not contain `async-openai`, `anthropic-sdk`, or `reqwest`. `ih-core` may name `ImageGenerate`, `VisionOcr`, and `CountTokens`. The test is that allowlist. It is not a grep for `ocr` or `image`. A missing key on `POST /v1/ocr` does not increment the rate-limit counter. An authorized key with zero RPM is 429, not 501.

**Performance check.** CI smoke on chat must be unchanged. The 501 route is not part of the lab gate.

**Exit.** The architecture test passes. A later image adapter can be a new crate that implements `ProviderAdapter` and registers a path.

**Size.** S. Slips if we implement a real provider "while we are here". That is a post-GA phase, not this one.

### Post-GA phases (not scheduled here)

| Later phase | First adapter | Why it is not GA |
| --- | --- | --- |
| Image generation | `POST /v1/images/generations` to OpenAI, pass-through | Large response bodies change the memory budget. Needs its own lab gate. |
| Image edit | `POST /v1/images/edits` | Multipart, not JSON. The body cap and the scan do not apply the same way. Design that when the first image phase is real. |
| OCR | `POST /v1/ocr` | No vendor standard. Pick the provider when a tenant asks. |
| Video | `POST /v1/videos` and `GET /v1/videos/{id}` | Async jobs, polling, object storage for outputs. |
| Audio | `POST /v1/audio/transcriptions`, `POST /v1/audio/speech` | Multipart and binary responses. |
| Responses API | `POST /v1/responses` | Separate event protocol. Do it as pass-through, still no translation, when chat compatibility is not the pressing gap. |
| Legacy completions | `POST /v1/completions` | Only if a local-server tenant requires it. |
| Semantic cache | n/a | Exact-match cache is a product decision because it stores prompts. It stays off until the privacy story for cache keys is written. Not a silent follow-up. |
| Guardrails | hook trait before `prepare` | A hook that buffers the body is a latency and privacy change. It needs its own design. The adapter trait is not that hook. |
| SCIM and SAML | control plane | After OIDC has one real IdP in production. |

Each of those is additive if Phase 12's crate allowlist held. If a post-GA design requires a change to the lease-task admit path or to the snapshot major with no compatibility story, it has violated this document and needs a new ADR. Per-org snapshots are not one of these rows. They are the separate design in Open questions.

## Test strategy

| Layer | Where | What "pass" means |
| --- | --- | --- |
| Unit | `cargo test`, `pytest`, `vitest` | Pure logic: scan, buckets, RBAC decisions, crypto round trip, cost math. |
| Contract | `contracts/fixtures/**` replayed by `ih-mock` | Response bytes match the fixture for the golden cases. Fixtures are short and original. When a vendor changes a schema, we update the fixture in a reviewed change, not by loosening the assert. |
| Integration | compose in CI | Control plane and data plane together: snapshot publish, revoke, usage sums, privacy default. |
| RBAC matrix | pytest | Every "no" cell returns 403. Every "yes" cell used by the console returns 2xx. |
| Load smoke | CI, `ih-load`, 300 RPS, 15 s | p99 in-process overhead < 15 ms, no 5xx, no dropped usage once Phase 7 exists. |
| Lab gate | manual or a dedicated runner, recorded under `docs/perf/` | The numeric budgets for that phase. |
| Security | Its own CI job from the Phase 10 security PR, kept after that | SSRF pin on a real pool, key hashing, admin bind `127.0.0.1:8081`, snapshot pull `http://ih-control:8001/internal/snapshot` with no host-port publish and absent on port 8000, snapshot monotonicity, RBAC matrix, cross-org and cross-team IDOR, spill file has no prompt. Not the soak. |
| Schema | CI `schema-drift` | JSON Schema, Rust, and Python agree on `minimal.json`. |

`ih-mock` behaviors required from Phase 1: immediate JSON, SSE replay, stall before headers, RST before headers, 503 then success on a later connection, error event after the first SSE chunk, and a recorded timestamp of header arrival so TTFB added delay is `client_ttfb - (mock_header_time - client_send_time)` adjusted by the direct-to-mock baseline run on the same host in the same minute.

CI jobs, blocking: `fmt`, `clippy -D warnings`, `cargo test`, `ruff`, `pytest`, `tsc`, `schema-drift`, and from Phase 1 the load smoke. Lab gates are blocking for the phase exit and are not blocking for every pull request, because most PRs do not have the hardware. A PR that touches `crates/ih-gateway` or `crates/ih-core` and skips the smoke is not mergeable.

## Risks

| Risk | Severity | What we will do |
| --- | --- | --- |
| OpenAI or Anthropic changes a schema and our pass-through still works, but our usage parser misses tokens | Medium | Parsers accept unknown events. A missing usage field meters the estimate and increments `ih_usage_estimated_total`. Contract fixtures are updated when we notice, not by parsing every beta field. |
| Someone inserts a middleware framework or a full `serde_json::Value` parse "for logging" | High | The hot-path scan is the slice parser. Phase 12's route-crate allowlist can be extended to deny `serde_json::Value` in `routes/`. Review rule in ADR 0002. |
| Redis becomes a synchronous dependency | High | Request-task code is not allowed to hold a Redis client. The lease client lives in the lease task. A test in Phase 6 blocks Redis and asserts the request p99 does not track the block. |
| Redis loss lets every replica admit the full RPM or the full budget | High | The Redis-unavailable matrix. More than one replica spends only the last RPM or TPM grant. Budgets fail closed at every replica count. Phase 6 tests two processes. Recovery reconciles before the next grant. |
| Prompt retention becomes a privacy incident | High | Default off. Encryption. Redaction. Short life. The test that a stock org writes no objects is in CI from Phase 9 onward. |
| Provider key exfiltration via snapshot, logs, or the API | High | Envelope encryption, encrypted snapshot, write-only API, log redaction tests. |
| Fallback storm | Medium | Attempt cap 3, breaker, inflight cap, jitter. The cap is a constant, not a configuration that an org admin can set to 50. `max_attempts` in the schema is checked `<= 3`. |
| Control plane compile stalls publishes at high tenant counts | Medium | One compiler leader, 200 ms quiet, compiled blob, 50,000 key bound measured in Phase 5 and Phase 6. Past that bound is a new design (per-org snapshots), not a v1 shard. Compile is not on the request path. |
| Double-billing on retry | Medium | Commit when the first byte of the status line is written. 429 is not retried on the same deployment. Residual risk: the provider may have generated a completion and lost the connection before headers. We accept that for 408/502/503/504 and connect errors. We do not accept it for a committed status line. |
| Protocol drift on `anthropic-version` | Low | Default is per deployment, not a constant buried in a match arm. Forward the client header when present. |
| Lab gate is flaky | Medium | CI uses the loose smoke. The lab gate runs on a named host class and is an average of 3 runs, all of which must pass. One noisy run does not rewrite the budget. |
| Scope creep into translation, Responses, or image inside a text phase | High | Each phase lists what is not built. A PR that adds it fails review against that list. |

## Key decisions

| Decision | Rationale |
| --- | --- |
| Split plane. Rust is the only process on the inference path. FastAPI is the control plane. | Meets the stack constraint and the latency budget. A Python process per token does not. |
| Hyper, not axum and not Pingora. | The data plane is a byte splice with a small router. Axum's extractors and Pingora's proxy runtime both add a way to buffer or a runtime we would fight. |
| In-memory snapshot. Postgres is the revision source. Redis stores the latest blob behind a Lua CAS and a pub/sub hint. | Removes cache-miss-to-Postgres (LiteLLM) and per-request Redis (Portkey) from the hot path, and stops a stale compile from restoring a revoked key. |
| Same-family pass-through. No OpenAI↔Anthropic translation in v1. | Preserves provider fields, keeps the forward path at "scan plus optional model patch", and avoids a class of compatibility bugs. |
| Project belongs to a team. Keys belong to a project. | Matches LiteLLM's enterprise hierarchy and the requirement that users create both teams and projects. Portkey workspaces collapse those two and were rejected for that reason. |
| Virtual key id is 16 CSPRNG bytes. The secret is SHA-256 of 256 CSPRNG bits, compared in constant time. One environment, taken from the project. Passwords are argon2id on the control plane only. | A UUIDv7 would leak creation time and is not 128 random bits. High-entropy secrets do not need a slow hash on the token path. Passwords do, and they are not on that path. |
| Leased local integer counters. Empty local lease denies. The request task never touches Redis or Postgres. The lease task reads `usage_rollups` only when Redis has answered and the budget key is absent, then `SETNX`. When Redis is down, more than one replica spends only the last RPM or TPM grant and then denies. One replica may enforce the full RPM or TPM window locally. Budgets fail closed once the reserved remainder is gone, at every replica count, with no fail-open switch. Recovery reconciles before the next grant. The usage task is the only data-plane writer. | Cluster accuracy is allowed to under-admit. It is not allowed to add an RTT, and it is not allowed to multiply a budget by the replica count. RPM, TPM, and budgets are three integer counters, not one `f64` bucket. `max_concurrent` is per process and the console says so. The rollup seed is Phase 7. The Phase 6 restart test observes the Redis counter with Redis still up. |
| TPM pre-charges `bytes/4 + max_completion_tokens` (else `max_tokens`, else 256). An estimate above the limit is 429. Refunds go through the lease task. | The real count arrives too late to admit the request. Clamping the estimate would admit a request the limit cannot cover. Calling count-tokens to admit would add an upstream round trip. |
| Retry commits when the first byte of the status line is written, at most 3 attempts. 429 is not retried on the same deployment. Circuit breaker is local. | Bounds double-billing and fallback storms. A shared breaker in Redis would be another synchronous dependency. |
| Bodies are not stored by default and are barred from Postgres. Opt-in is redacted, then encrypted, 7 days, object storage, written only by the data-plane usage task. Without object storage the effective mode is off. | Metadata is what operators need. Prompts are the privacy incident. The spill file is metadata only. |
| Session cookie is 32 random bytes. The row stores SHA-256. Admin keys are a separate table and cannot call `/v1`. | Avoids tokens in `localStorage`, avoids a database read becoming a session theft, and avoids one credential that can both edit policy and call models. |
| One snapshot HKDF schedule. Decrypted JSON holds provider secrets in plaintext. Both planes share `IH_MASTER_KEY`. | Python and Rust must decrypt the same blob. A second unwrap on the data plane is a second implementation to get wrong. Every replica holding every secret is accepted for this single-company self-host. |
| Vite static build served by FastAPI. Not Next.js. | No SSR requirement. One less runtime. |
| `GET /v1/models` is dispatched on `anthropic-version` and served from the catalog. | The path collides, and proxying the provider's list would ignore allow-lists. |
| Responses API, legacy completions, and every non-text modality are reserved and not in Phases 0–12. | Chat and Messages are the interop surface. The others are real products with different body types, and they would delay a shippable text gateway. |
| Performance numbers in this document are gates, not claims. LiteLLM's 0.9 ms / 1.8 ms figures are a test-branch vendor run on 10k–50k token bodies, not this 1 KiB gate. TensorZero's sub-millisecond p99 was measured with ClickHouse logging off. | The repository is empty. Those citations still justify refusing Python on the hot path. They do not certify the Phase 1 number. |
| Text GA ends at Phase 10. Phase 11 and 12 are part of the same program but are identity and the extension proof, not more hot-path features. | Keeps "shippable" from depending on OIDC or on a fake OCR provider. |

## PR plan

Each PR is one reviewable diff. A two-hour soak and a lab-host measurement are phase-exit artifacts, not pull requests that block CI. Later PRs in a phase may depend on earlier ones. Do not combine phases into a single PR. The count is 37 because deployments, prices, budgets, rate limits, invitations, team members, the security suite, and the soak report are no longer packed into one diff.

| # | Phase | Title | Depends on | What changes |
| --- | --- | --- | --- | --- |
| 1 | 0 | chore: initialize workspace, CI, and compose skeleton | — | Root `Cargo.toml`, `rust-toolchain.toml`, crate stubs, `services/control` health route, `apps/console` placeholder, `deploy/compose.yaml` for Postgres and Redis, `.github/workflows/ci.yml` running fmt, clippy, pytest, tsc. |
| 2 | 0 | docs: ADRs, threat model, and snapshot schema | 1 | `docs/adr/0001-split-plane.md`, `0002-hyper.md`, `0003-same-family-fallback.md`, `docs/threat-model.md`, `docs/runbooks/credentials.md`, `contracts/snapshot.schema.json`, `contracts/fixtures/snapshot/minimal.json`. |
| 3 | 0 | build: generate snapshot types for Rust and Python | 2 | `typify` build script, `datamodel-code-generator` invocation, `schema-drift` CI job. |
| 4 | 1 | feat(gateway): hyper server, limits, and admin port | 1 | Accept loop, timeouts, body cap, request id, `/healthz`, `/readyz` (snapshot required), `/metrics`, `IH_BENCH_OPEN` loopback check. |
| 5 | 1 | feat(openai): chat completions passthrough | 4 | Slice scanner, header allowlist, 415 on content-encoding, forward original bytes, env config. |
| 6 | 1 | feat(mock): scripted upstream and contract fixtures | 5 | `crates/ih-mock`, OpenAI fixtures, abort and stall integration tests. |
| 7 | 1 | test(load): overhead harness and CI smoke | 6 | `crates/ih-load` and the 300 RPS / 15 s smoke. Merges without a lab host. Does not add `docs/perf/phase1.md`. |
| 8 | 1 | docs(perf): Phase 1 lab gate | 7 | `docs/perf/phase1.md` recorded on the lab host. Phase-exit artifact. Phase 2 PRs depend on it. |
| 9 | 2 | refactor(core): ProviderAdapter, PreparedCall, Usage | 5, 8 | Move the OpenAI forward behind the trait. `CountTokens` is in the enum. No behavior change on chat. |
| 10 | 2 | feat(anthropic): messages stream and non-stream | 9 | `crates/ih-providers-anthropic`, fixtures, version-header default. |
| 11 | 2 | feat(anthropic): count_tokens, error mapping, batches 501 | 10 | `CountTokens` admission, Anthropic errors, mid-stream error event, dispatch tests. |
| 12 | 3 | feat(openai): embeddings and catalog model list | 11 | Embeddings forward, both model-list shapes, collision tests. |
| 13 | 3 | feat(auth): virtual keys from a dev snapshot file | 12 | 16-byte ids, SHA-256, `subtle` compare, allow-list, expiry, one environment. |
| 14 | 4 | feat(router): weights, timeouts, and model splice | 13 | Target selection, splice plus `Content-Length`, per-try timeout, pinned `Host`. |
| 15 | 4 | feat(router): retries, fallback, circuit breaker | 14 | Status-line commit, 256 KiB error cap, 429 fallback, breaker, 100-stream test. |
| 16 | 5 | feat(control): schema and bootstrap owner | 3 | Alembic `0001`, composite key foreign keys, `snapshot_state`, bootstrap password file mode `0600`. |
| 17 | 5 | feat(control): sessions, CSRF, CSP, and RBAC | 16 | Cookie hash, `last_seen_at`, absolute expiry, login rate limit, argon2id parameters, no CORS, deny-cell tests. |
| 18 | 5 | feat(control): invitations and team members | 17 | Invite token hashed at rest, accept route, team member CRUD. |
| 19 | 5 | feat(control): virtual key issue and revoke | 18 | Show-once token, prefix derived from the project, audit row. |
| 20 | 5 | feat(control): admin keys | 17 | `admin_keys` table, issue and revoke, prefix rejected on `/v1` by a unit test of the parser shared with the gateway. |
| 21 | 5 | feat(control): credentials and SSRF pin | 16 | Credential HKDF, write-only responses, strip userinfo and query, reject mapped IPv6 and odd literals, store `pinned_addr`. |
| 22 | 5 | feat(control): deployments | 21 | Deployment CRUD with the request and response bodies in the API section. |
| 23 | 5 | feat(control): prices | 16 | `GET`/`PUT` prices, load `deploy/prices.seed.json` as `source=seed`. |
| 24 | 5 | feat(control): budgets and rate limits | 19 | Budget and rate-limit CRUD. Integer micro-USD. Key scope id is the 16-byte id. |
| 25 | 5 | feat(control): snapshot publish | 19, 20, 22, 23, 24 | Compiler leader, Lua CAS, reconciler, cross-family compile failure, stale-compile and crash-before-SET tests. |
| 26 | 6 | feat(gateway): load encrypted snapshot | 15, 25 | Decrypt with the one HKDF schedule, `ArcSwap`, pull `http://ih-control:8001/internal/snapshot` (bind `0.0.0.0:8001`, no host-port publish), monotonic apply, `readyz`. |
| 27 | 6 | feat(gateway): local limits and budget leases | 26 | `parking_lot` lock order, integer RPM/TPM/budget leases, Redis-unavailable matrix. Restart test observes the Redis counter with Redis still up. Two-process Redis-down test. Rollup seed is PR 28. Two-node refund test. |
| 28 | 7 | feat(usage): idempotent pipeline | 27 | Staging `COPY`, `usage_request_ids`, additive rollups, budget `SETNX` from rollups only after Redis answers and the key is absent, `metrics`, partitions, encrypted metadata spill, drain flush. |
| 29 | 7 | feat(control): usage query API | 28 | `GET /usage`, scope checks, billing role shape. |
| 30 | 8 | feat(console): shell, login, teams, projects | 17 | Vite app served by FastAPI, cookie login, CSP, team and project pages, empty states. |
| 31 | 8 | feat(console): keys, providers, routes, limits, usage | 29, 30 | Show-once modal, credential form, route editor, limits form with the per-process label, usage page, Playwright smoke. |
| 32 | 9 | feat(obs): request metadata, audit, privacy | 28, 30 | Metadata partitions, opt-in body path, audit API, log and audit pages. Depends on the console shell. |
| 33 | 9 | feat(obs): OpenTelemetry export | 32 | OTLP behind env. Span and log denylist includes auth headers and the internal token. |
| 34 | 10 | test(security): CI security suite | 27, 28, 17 | SSRF pin on a real pool, admin bind `127.0.0.1:8081`, no `/internal/snapshot` on port 8000, pull `http://ih-control:8001/internal/snapshot` with no host publish, RBAC IDOR, snapshot monotonicity, spill file has no prompt. Does not run the soak. Does not depend on OpenTelemetry. |
| 35 | 10 | docs(perf): Phase 10 lab gate and soak | 34 | `docs/perf/phase10.md` and the 2-hour soak report. Phase-exit artifact, not a feature diff, not a CI job. |
| 36 | 11 | feat(identity): OIDC, trusted-proxy allowlist, retention | 35 | OIDC code flow, `IH_TRUSTED_PROXY_CIDRS` tests, retention job drops event partitions and `usage_request_ids` older than 7 days, and discards a spill older than that window. |
| 37 | 12 | feat(modality): reserved routes and allowlist | 36 | `ih-modalities-reserved` 501s after auth and rate limit, route-crate allowlist. |

PRs 1–3 are Phase 0. PRs 4–7 land the data plane and the CI smoke with no control plane and no lab host. PR 8 is the Phase 1 exit and blocks PR 9. PRs 16–25 do not require the lab host. PR 25 does not exist until deployments, prices, budgets, rate limits, invitations, team members, virtual keys, and admin keys have their own diffs. PR 32 depends on the console shell (PR 30), not only on the usage pipeline. PR 34 is the security suite and merges in CI without waiting for PR 33 or for the soak. PR 35 records the soak and contains no feature commits. A fix found by the soak is a separate PR.

Post-GA PR groups, not sequenced: image generation adapter and its lab gate; image edit multipart; OCR adapter; video job adapter; audio adapters; Responses pass-through; semantic cache design (ADR first, because it stores prompts); guardrail hook design (ADR first, because it can buffer).

## Open questions

These are the only decisions that need a product owner. Everything else in this document is decided.

1. **Stay a single-company self-host, or design multi-tenant SaaS isolation?** Multi-tenant SaaS means per-org snapshots and a data plane that cannot decrypt another tenant's provider secrets. The snapshot in this document is global: every replica holds every provider secret in memory. That is acceptable for one company running many teams. It is not a billing page, and it is not a phase inserted before the console. The implementation plan stays single-company self-host through Phase 12. Choosing SaaS isolation is a new design.
2. **Where do opt-in prompt bodies live?** This document places them in S3-compatible object storage, encrypted, 7 days, not in Postgres. If the operator's environment cannot run object storage, the alternative is to keep the feature off, not to put bodies in Postgres. Confirm that "off unless object storage is configured" is acceptable.
3. **Cloud KMS in v1, or local master key only?** v1 implements `LocalMasterKey` and the `KeyProvider` trait, and does not implement a cloud KMS client. Confirm that a file-backed master key is acceptable for the first self-host, with KMS as a later `KeyProvider` implementation rather than a Phase 5 blocker.

## References

- OpenAI chat completions and streaming: https://platform.openai.com/docs/api-reference/chat/streaming and https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events/
- OpenAI streaming guide (Responses versus chat): https://developers.openai.com/api/docs/guides/streaming-responses
- OpenAI embeddings: https://developers.openai.com/api/reference/resources/embeddings/
- OpenAI images: https://developers.openai.com/api/reference/ and https://developers.openai.com/api/docs/guides/image-generation
- OpenAI videos: https://developers.openai.com/api/reference/resources/videos/methods/create/
- Anthropic API overview (Messages, token counting, models, batches): https://platform.claude.com/docs/en/api/overview
- Anthropic count tokens: https://platform.claude.com/docs/en/api/messages/count_tokens
- Anthropic streaming: https://docs.claude.com/en/docs/build-with-claude/streaming
- Anthropic list models: https://platform.claude.com/docs/en/api/models/list
- LiteLLM request lifecycle: https://docs.litellm.ai/docs/proxy/architecture
- LiteLLM componentized deployment: https://docs.litellm.ai/blog/componentized-deployment
- LiteLLM Rust path and what is still forwarded to Python: https://docs.litellm.ai/blog/rust-messages-native-gateway and https://docs.litellm.ai/rust-migration
- LiteLLM December 2026 town hall (shipping fast path versus the test branch): https://docs.litellm.ai/blog/december-townhall-updates
- LiteLLM Better Benchmarks (vendor-run, test branch `litellm_customer_proxy` commit `5990e10f`): https://docs.litellm.ai/blog/better-benchmarks
- LiteLLM Rust benchmark write-up (vendor-run, lighter memory figure, not the November feature-on run): https://docs.litellm.ai/blog/rust-ai-gateway-benchmarks
- TensorZero benchmarks (p99 with observability disabled): http://tensorzero.com/docs/gateway/benchmarks
- LiteLLM project hierarchy: https://docs.litellm.ai/docs/proxy/project_management
- LiteLLM identities: https://docs.litellm.ai/docs/proxy/multi_tenant_architecture
- Bifrost repository (Go): https://github.com/maximhq/bifrost
- Bifrost marketing overhead claim: https://www.getmaxim.ai/bifrost
- Bifrost benchmark methodology: https://www.getmaxim.ai/docs/bifrost/overview/benchmarks
- TensorZero README latency claim: https://github.com/tensorzero/tensorzero/blob/main/README.md
- Portkey OSS gateway: https://github.com/Portkey-AI/gateway
- Portkey hybrid data plane: https://docs.portkey.ai/docs/aigw/self-hosting/hybrid-deployments/architecture
- Portkey workspaces: https://portkey.ai/docs/virtual_key_old/product/enterprise-offering/org-management/workspaces
- Cloudflare AI Gateway: https://developers.cloudflare.com/ai-gateway/
- Helicone AI Gateway: https://github.com/Helicone/ai-gateway
- OpenRouter (hosted, not self-host): https://openrouter.ai/llms.txt and https://openrouter.ai/pricing
- OpenRouter provider routing: https://openrouter.ai/docs/guides/routing/provider-selection
