# IntelliHelper AI Gateway

A self-hosted, enterprise AI gateway. Applications send **OpenAI-compatible** and **Anthropic-compatible** text requests to one endpoint; the gateway authenticates a virtual key against an in-memory snapshot, enforces project policy, routes to a provider credential the tenant never sees, streams the response, and meters usage.

The system is split into three processes so that Python never sits on the token path:

| Component | Technology | Role |
| --- | --- | --- |
| **`ih-gateway`** | Rust (Tokio + hyper) | Data plane. The only process on the inference hot path. Serves `/v1/*`, authenticates virtual keys from an in-memory `arc-swap` snapshot, applies routing/rate limits/budgets, streams upstream, emits usage. |
| **`ih-control`** | Python 3.12 + FastAPI | Control plane. Organizations, teams, projects, memberships, RBAC, virtual keys, encrypted provider credentials, model catalog, routes, budgets, rate limits, audit, usage queries, OIDC. Compiles and publishes the encrypted snapshot. |
| **`console`** | React 19 + TypeScript + Vite | Operator UI. Talks only to the control plane on the session cookie. |

**State:** Postgres is the source of truth. The control plane publishes a versioned, AES-GCM-encrypted snapshot to Redis (with a Lua CAS) and serves it on a private listener; the gateway hot-reloads it and never blocks a request on Postgres or Redis.

See [`docs/ai-gateway-design.md`](docs/ai-gateway-design.md) for the full architecture, phase plan, and performance budgets, [`docs/threat-model.md`](docs/threat-model.md) for the security table, and [`docs/adr/`](docs/adr/) for architecture decisions.

## Features

- **Protocol surface (data plane)**
  - OpenAI: `POST /v1/chat/completions` (stream and non-stream), `POST /v1/embeddings`, `GET /v1/models`, `GET /v1/models/{id}`
  - Anthropic: `POST /v1/messages` (stream and non-stream), `POST /v1/messages/count_tokens`, `GET /v1/models` (`anthropic-version` selects the response shape)
  - Reserved modality paths (images, audio, videos, OCR, batches, `/v1/responses`) authenticate, authorize, and rate-limit first, then return `501`. Adapters are post-GA.
- **Provider families:** `openai`, `anthropic`, `openai_compatible`, `anthropic_compatible`, `google_ai_studio`, `vertex_ai`, `bedrock`, `bedrock_mantle`, `meta`, `openrouter`, `search`.
- **Routing:** per-project model routes with `priority` or `weighted` strategies, same-family fallback, attempt caps, circuit breaker, jitter, per-deployment inflight caps, and per-project IP allowlists with a trusted-proxy CIDR list.
- **Identity and access:** org / team / project hierarchy; roles owner, admin, billing, member at org level and team_admin, developer, viewer at team level; invitations; OIDC single sign-on per org; session cookie auth with a forced password change on first login.
- **Virtual keys:** show-once secrets (hashed at rest), key ids, expiry, per-key RPM/TPM, model allowlists, spend limits, and revocation. The gateway authenticates from memory; a snapshot miss never reads Postgres.
- **Provider credentials:** write-only API, encrypted in Postgres with a local master key, encrypted again in the published snapshot, redacted from logs/panic/metrics. Includes credential health checks and model discovery.
- **Budgets and rate limits:** org/team/project/key scopes, daily or monthly periods, RPM and TPM limits enforced in-memory on the data plane with Redis leases for multi-node coordination.
- **Usage and observability:** per-request metadata logs (prompt bodies off by default and only stored in S3-compatible object storage when explicitly configured), spend rollups, Prometheus `/metrics`, `/readyz`, `POST /admin/drain`, optional OpenTelemetry traces, and an audit log.
- **Console:** login, teams, projects, keys, providers, models, routes, limits, usage, request logs, audit — with dark and light mode.

## Repository layout

```text
crates/
  ih-core/                  shared kernel: snapshot config, auth, routing, limits, usage, error shapes
  ih-gateway/               data-plane binary and admin listener
  ih-providers-openai/      OpenAI protocol adapter and route table
  ih-providers-anthropic/   Anthropic Messages adapter and route table
  ih-providers-search/      public search paths
  ih-modalities-reserved/   reserved paths that answer 501 after the policy kernel
  ih-mock/                  mock upstream and load-test fixture server
  ih-load/                  load and stream test driver
services/control/           FastAPI control plane (ih_control), Alembic migrations, pytest suite
apps/console/               React + Vite operator console, Vitest tests, Playwright e2e
contracts/                  OpenAPI document, snapshot JSON Schema, protocol fixtures
deploy/                     docker compose file, Dockerfiles, load/soak/privacy scripts
deploy.sh                   one-command Docker Compose start
docs/                       design document, threat model, ADRs, perf reports, runbooks
scripts/                    generated-model and schema-drift helpers
dev.sh                      one-command local stack (control + gateway + console)
```

## Quick start (Docker Compose)

Docker and Docker Compose v2 are the only prerequisites. From a checkout:

```bash
./deploy.sh
```

That writes `deploy/.env` and the master key (both mode `0600`, both gitignored), builds the images, and starts Postgres 16, Redis (TLS + `requirepass`), the console, and the gateway. It prints the console URL, the gateway URL, and the one-time admin password. Sign in as `owner@localhost` and change the password.

```bash
./deploy.sh stop      # stop the stack; database and keys are kept
./deploy.sh           # start it again
./deploy.sh status
./deploy.sh logs
```

The first build compiles the Rust gateway and can take several minutes. Listeners default to `127.0.0.1`. If `8000`, `8080`, `5432`, or `6379` is already taken, the script picks the next free port and records it in `deploy/.env`.

To bring the stack up yourself instead, create the master key and export the required variables, then compose:

```bash
mkdir -p deploy/secrets
openssl rand -base64 32 > deploy/secrets/ih_master_key
chmod 600 deploy/secrets/ih_master_key

export IH_POSTGRES_PASSWORD='...'
export IH_REDIS_PASSWORD='...'
export IH_BOOTSTRAP_ADMIN_EMAIL='owner@example.com'
export IH_INTERNAL_TOKEN="$(openssl rand -hex 32)"   # at least 32 characters

docker compose -f deploy/compose.yaml up -d --build postgres redis ih-control ih-gateway
docker compose -f deploy/compose.yaml exec -T ih-control cat /var/lib/ih/bootstrap-password
```

The bootstrap password is written once, mode `0600`, and is never printed to logs. `IH_DEV_INSECURE_COOKIES=1` is required for the session cookie over plain HTTP. Leave it unset behind HTTPS. MinIO is optional and is only for prompt-body retention: add `minio minio-init` to the compose command and set the `IH_OBJECT_STORE_*` variables.

Compose publishes:

| Port | Service | Notes |
| --- | --- | --- |
| `8000` | `ih-control` public | Console and `/api/v1/*`. Does **not** serve `/internal`. Host port is `IH_CONTROL_PORT`. |
| `8001` | `ih-control` private | Internal snapshot pull only. Not published on the host. |
| `8080` | `ih-gateway` public | `/v1/*` and `GET /healthz`. Host port is `IH_GATEWAY_PORT`. |
| `8081` | `ih-gateway` admin | Loopback inside the container: `/metrics`, `/readyz`, `POST /admin/drain`. Not published. |
| `5432` | Postgres | Host port is `IH_POSTGRES_PORT` (default `5432`). Data is the `ih-postgres` volume. |
| `6379` | Redis | TLS enforced. Host port is `IH_REDIS_PORT` (default `6379`). |

## Quick start (local development with `dev.sh`)

Prerequisites:

- Rust stable (see `rust-toolchain.toml`), Python 3.12 (`python3.12` or `$HOME/.local/bin/python3.12`), OpenSSL, Node.js 22 + npm
- Postgres reachable at `127.0.0.1:5432` (the default database is `$(whoami)`; `dev.sh` creates the `ih` database if it does not exist)
- Redis reachable at `127.0.0.1:6379`
- A master key file, created with `openssl rand -base64 32 > deploy/secrets/ih_master_key && chmod 600 deploy/secrets/ih_master_key`

Then:

```bash
./dev.sh start      # starts control, gateway, and console
./dev.sh status     # shows URLs and login email
./dev.sh stop       # stops all three
./dev.sh restart    # reload routes/snapshot after console changes
```

`dev.sh` creates `.dev/env` on first run with local defaults (Postgres, Redis without TLS, insecure cookies for `http://127.0.0.1`), installs the control plane into `.dev/venv`, and prints the console, control, and gateway URLs plus the bootstrap password path (`.dev/bootstrap/password`). It picks alternate ports (`8010/8011`, `8082`, `5174`, `5175`) if the defaults are busy. The gateway reads routes from the snapshot taken at startup, so run `./dev.sh restart` after changing routes.

## Using the gateway

1. Create an org, team, and project in the console.
2. Add a provider credential (Providers), a deployment and call name (Models), and, if needed, a route policy (Routes) and budgets/rate limits (Limits).
3. Issue a virtual key (Keys). The secret is shown once.
4. Call the gateway like any OpenAI or Anthropic client:

```bash
curl http://127.0.0.1:8080/v1/chat/completions \
  -H "Authorization: Bearer <VIRTUAL_KEY>" \
  -H "Content-Type: application/json" \
  -d '{"model":"<CALL_NAME>","messages":[{"role":"user","content":"hello"}]}'
```

```bash
curl http://127.0.0.1:8080/v1/messages \
  -H "x-api-key: <VIRTUAL_KEY>" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{"model":"<CALL_NAME>","max_tokens":64,"messages":[{"role":"user","content":"hello"}]}'
```

The gateway forwards bytes preserving the protocol family; it does not translate between OpenAI and Anthropic bodies.

## Configuration

### Control plane (`ih-control`)

| Variable | Required | Purpose |
| --- | --- | --- |
| `IH_MASTER_KEY_FILE` | yes | Path to the 32-byte master key file, mode `0600`. |
| `IH_MASTER_KEY_NEXT` | no | Second key accepted during rotation. |
| `IH_DATABASE_URL` | yes | SQLAlchemy URL, e.g. `postgresql+psycopg://...`. |
| `IH_REDIS_URL` | yes | Redis URL (`rediss://` in compose). |
| `IH_REDIS_TLS_INSECURE` | no | `1` skips TLS cert verification (compose's self-signed Redis). |
| `IH_BOOTSTRAP_ADMIN_EMAIL` | yes | First owner account. |
| `IH_BOOTSTRAP_PASSWORD_PATH` | no | Where the one-time bootstrap password is written (default `/var/lib/ih/bootstrap-password`). |
| `IH_INTERNAL_TOKEN` | yes | Bearer token for `/internal/snapshot`; at least 32 chars. |
| `IH_COMPILER` | no | `0` disables the snapshot compiler loop. |
| `IH_CONSOLE_DIST` | no | Built console directory served at `/`. |
| `IH_PRICES_SEED` | no | Seed price file (defaults to `deploy/prices.seed.json`). |
| `IH_DEV_INSECURE_COOKIES` | no | `1` allows non-`Secure` session cookies for local HTTP. |
| `IH_OIDC_REDIRECT_URL` | no | Fixed OIDC callback URL behind a host-rewriting proxy. |
| `IH_ALLOW_INSECURE_UPSTREAM` | no | Allows plain-HTTP upstreams (dev only). |
| `IH_OBJECT_STORE_URL`, `IH_OBJECT_STORE_BUCKET`, `IH_OBJECT_STORE_ACCESS_KEY`, `IH_OBJECT_STORE_SECRET_KEY`, `IH_OBJECT_STORE_REGION`, `IH_OBJECT_STORE_PREFIX` | no | S3-compatible storage for opt-in encrypted prompt bodies. Unset means body retention is off. |

The public listener serves `/api/v1/*`, `/` (console), and `/healthz`. The private listener on port `8001` serves only `GET /internal/snapshot`.

### Data plane (`ih-gateway`)

| Variable | Default | Purpose |
| --- | --- | --- |
| `IH_MASTER_KEY_FILE` | — (required) | Master key used to decrypt the snapshot. |
| `IH_CONTROL_SNAPSHOT_URL` | — | Snapshot pull URL, e.g. `http://ih-control:8001/internal/snapshot`. |
| `IH_INTERNAL_TOKEN` | — | Bearer token sent to the pull URL. |
| `IH_BIND` | `0.0.0.0:8080` | Public listener. |
| `IH_ADMIN_BIND` | `127.0.0.1:8081` | Admin listener (`/metrics`, `/readyz`, `POST /admin/drain`). Must be a loopback address; the gateway refuses to boot otherwise. |
| `IH_DATABASE_URL` | — | Postgres URL for async usage batches (not used on the request path). |
| `IH_REDIS_URL` | — | Redis pub/sub notify and rate-limit leases. |
| `IH_SNAPSHOT_LKG` | — | Last-known-good snapshot file path. |
| `IH_SNAPSHOT_PATH`, `IH_SNAPSHOT_DEV` | — | Dev-only plaintext snapshot load; requires `IH_SNAPSHOT_DEV=1` and file mode `0600`. |
| `IH_TRUSTED_PROXY_CIDRS` | empty | Peers whose `X-Forwarded-For` is trusted. Empty ignores the header. |
| `IH_REQUEST_LOG_SAMPLE` | `1.0` | Share of requests writing request metadata. |
| `IH_OTEL_ENDPOINT` | — | Opt-in OpenTelemetry endpoint. |
| `IH_REPLICA_COUNT` | — | Replica count used for budget lease sharding. |
| `IH_PER_TRY_TIMEOUT_MS`, `IH_TOTAL_TIMEOUT_MS` | — | Upstream attempt and total deadline overrides. |
| `IH_ALLOW_CORE_DUMPS` | `0` | Core dumps are disabled by default because a snapshot contains provider secrets. |
| `IH_ALLOW_INSECURE_UPSTREAM` | `0` | Dev only: allow plain-HTTP upstreams. |
| `IH_BENCH_OPEN`, `IH_UPSTREAM_BASE_URL`, `IH_UPSTREAM_API_KEY`, `IH_GATEWAY_KEY` | — | Benchmark/development single-upstream mode. |

## Development and testing

CI runs these jobs (see `.github/workflows/ci.yml`):

```bash
# Rust workspace
cargo build -p ih-core                 # generates gitignored snapshot_gen.rs first
cargo fmt --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# Python control plane (needs Postgres and Redis)
python -m pip install -e "services/control[dev]"
python scripts/generate_models.py      # generates gitignored snapshot pydantic models
python scripts/schema_drift.py
python -m ruff check services/control scripts
pyright
(cd services/control && IH_TEST_DATABASE_URL=postgresql+psycopg://ih:ih@localhost:5432/ih_test \
  IH_TEST_REDIS_URL=redis://localhost:6379/15 python -m pytest)

# Console
cd apps/console
npm ci
npx tsc --noEmit
npx vitest run
npx playwright test                     # e2e, requires a running control plane
```

Other checks in CI: `bash deploy/load/smoke.sh` (300 RPS for 15s with in-process p99 < 15 ms) and `python deploy/privacy/privacy.py` (privacy suite against a release build).

## Security notes

- The master key file must be mode `0600`. Back it up separately from Postgres; losing it loses stored provider credentials (there is no escrow). See [`docs/runbooks/credentials.md`](docs/runbooks/credentials.md) for rotation, revocation, and restore.
- Provider secrets are write-only, encrypted at rest and in the snapshot, and redacted from logs, metrics, traces, panics, and admin endpoints.
- Login attempts and rate limits use control-plane and data-plane Redis state respectively; the request path never waits on Redis or Postgres for authentication.
- Prompt bodies are not stored by default; opt-in requires S3-compatible object storage and a retention window.
- Virtual key secrets are shown once and stored only as hashes.
- Snapshot publishes are monotonic; a stale or replayed Redis blob cannot roll a gateway backward.

## Documentation

- [System design](docs/ai-gateway-design.md)
- [Threat model](docs/threat-model.md)
- [Credential operations runbook](docs/runbooks/credentials.md)
- [Architecture decision records](docs/adr/)
- [Performance reports](docs/perf/)

## License

Apache-2.0, as declared in `Cargo.toml`.
