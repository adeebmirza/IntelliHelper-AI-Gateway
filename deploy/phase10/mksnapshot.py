#!/usr/bin/env python3
"""Write a Phase 10 dev snapshot and its virtual-key tokens.

The gateway loads this file with IH_SNAPSHOT_PATH + IH_SNAPSHOT_DEV=1. It is
the same shape deploy/load/smoke.sh builds, with the differences the Phase 10
bar needs:

* N deployments behind one route, because DEPLOYMENT_INFLIGHT is 256 per
  deployment per process. 2,000 concurrent streams need ceil(2000/256) = 8
  deployments, and the schema caps a route at 8 target positions (0..7).
* limits on every scope the request charges (org, team, project, key), all far
  above the offered load.
* one price row, so a budget limit can be priced if the runner asks for one.
* an optional second project, credential, deployment, and route, reachable
  through its own virtual key. The soak needs this: ih-load sends both the
  500 RPS non-stream load and the 200 long-lived streams to the same path with
  the same model, so the only thing that can tell them apart is the key's
  project. The load key routes to a mock with a fixed body; the stream key
  routes to a mock running the Pace script.

The rpm and tpm defaults are deliberately enormous. `Books::admit` denies a
request whose own tpm estimate exceeds the limit, and the degraded local
fallback caps the sum for the current minute, so a 1 MiB body at 2,000 RPS
(about 2.6e5 tokens per request) needs a tpm limit in the 1e13 range to stay
"above the load".

`max_concurrent` defaults to null, exactly like deploy/load/smoke.sh. When it
is set, `Books::admit` returns a `LimitHold` and every request takes and
releases one mutex per scope on the hot path; that is a real cost and it is
the runner's choice whether the gate should include it.

Budgets are OFF by default. Without a lease store the process is degraded and
`Books::admit` passes allow_local=false for the day/month counters, so a priced
request with a budget limit is denied with budget_exceeded. A runner that wants
budgets in the gate must also give the harness a lease store
(PHASE10_REDIS_URL) and pass --budget-micro-usd.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os

ORG = "00000000-0000-0000-0000-000000000001"
TEAM = "00000000-0000-0000-0000-000000000002"
PROJECT = "00000000-0000-0000-0000-000000000003"
CREDENTIAL = "00000000-0000-0000-0000-000000000004"
DEPLOYMENT_BASE = 0x10  # 00000000-0000-0000-0000-000000000010 + index

STREAM_TEAM = "00000000-0000-0000-0000-000000000012"
STREAM_PROJECT = "00000000-0000-0000-0000-000000000013"
STREAM_CREDENTIAL = "00000000-0000-0000-0000-000000000014"
STREAM_DEPLOYMENT = "00000000-0000-0000-0000-000000000015"
STREAM_KEY_ID = bytes([0xA1]) * 16

SECRET = bytes([0x22]) * 32
PREFIX = "ihk_test_"


def b32(raw: bytes) -> str:
    return base64.b32encode(raw).decode().rstrip("=")


def token_for_id(key_id: bytes) -> str:
    return f"{PREFIX}{b32(key_id)}_{b32(SECRET)}"


def key_id_bytes(index: int) -> bytes:
    return index.to_bytes(16, "big")


def key_row(key_id: bytes, project: str, team: str) -> dict:
    return {
        "key_id_b64": base64.b64encode(key_id).decode(),
        "org_id": ORG,
        "team_id": team,
        "project_id": project,
        "project_ids": [project],
        "prefix": PREFIX,
        "secret_hash_b64": base64.b64encode(hashlib.sha256(SECRET).digest()).decode(),
        "model_allowlist": None,
        "expires_at": None,
    }


def limit_row(scope_type: str, scope_id: str, args: argparse.Namespace) -> dict:
    budget = args.budget_micro_usd
    return {
        "scope_type": scope_type,
        "scope_id": scope_id,
        "rpm": args.rpm,
        "tpm": args.tpm,
        "max_concurrent": args.max_concurrent,
        "budget_day_micro_usd": budget,
        "budget_month_micro_usd": budget,
    }


def build(args: argparse.Namespace) -> dict:
    host = args.upstream.rsplit(":", 1)[0]
    deployments = []
    targets = []
    for index in range(args.deployments):
        deployment_id = f"00000000-0000-0000-0000-{DEPLOYMENT_BASE + index:012x}"
        deployments.append(
            {
                "id": deployment_id,
                "org_id": ORG,
                "credential_id": CREDENTIAL,
                "provider_model": args.model,
                "capability": "text.chat",
                "family": "openai",
            }
        )
        targets.append({"position": index, "deployment_id": deployment_id, "weight": 1})

    keys = [key_row(key_id_bytes(index), PROJECT, TEAM) for index in range(args.keys)]

    limits = []
    scopes = [scope.strip() for scope in args.limit_scopes.split(",") if scope.strip()]
    for scope in scopes:
        if scope == "org":
            limits.append(limit_row("org", ORG, args))
        elif scope == "team":
            limits.append(limit_row("team", TEAM, args))
        elif scope == "project":
            limits.append(limit_row("project", PROJECT, args))
        elif scope == "key":
            for row in keys:
                limits.append(limit_row("key", row["key_id_b64"], args))
        else:
            raise SystemExit(f"unknown limit scope {scope!r}")

    credentials = [
        {
            "id": CREDENTIAL,
            "org_id": ORG,
            "provider": "openai_compatible",
            "base_url": f"http://{args.upstream}/v1",
            "server_name": host,
            "pinned_addr": args.upstream,
            "secret": "phase10-upstream",
            "anthropic_version_default": "2023-06-01",
        }
    ]
    routes = [
        {
            "project_id": PROJECT,
            "public_model": args.model,
            "capability": "text.chat",
            "strategy": "priority",
            "max_attempts": 1,
            "per_try_timeout_ms": args.per_try_timeout_ms,
            "total_timeout_ms": args.total_timeout_ms,
            "targets": targets,
        }
    ]
    teams = [{"id": TEAM, "org_id": ORG}]
    projects = [
        {
            "id": PROJECT,
            "org_id": ORG,
            "team_id": TEAM,
            "environment": "development",
            "ip_allowlist": [],
        }
    ]

    if args.stream_upstream:
        stream_host = args.stream_upstream.rsplit(":", 1)[0]
        teams.append({"id": STREAM_TEAM, "org_id": ORG})
        projects.append(
            {
                "id": STREAM_PROJECT,
                "org_id": ORG,
                "team_id": STREAM_TEAM,
                "environment": "development",
                "ip_allowlist": [],
            }
        )
        credentials.append(
            {
                "id": STREAM_CREDENTIAL,
                "org_id": ORG,
                "provider": "openai_compatible",
                "base_url": f"http://{args.stream_upstream}/v1",
                "server_name": stream_host,
                "pinned_addr": args.stream_upstream,
                "secret": "phase10-upstream",
                "anthropic_version_default": "2023-06-01",
            }
        )
        deployments.append(
            {
                "id": STREAM_DEPLOYMENT,
                "org_id": ORG,
                "credential_id": STREAM_CREDENTIAL,
                "provider_model": args.model,
                "capability": "text.chat",
                "family": "openai",
            }
        )
        routes.append(
            {
                "project_id": STREAM_PROJECT,
                "public_model": args.model,
                "capability": "text.chat",
                "strategy": "priority",
                "max_attempts": 1,
                "per_try_timeout_ms": args.per_try_timeout_ms,
                "total_timeout_ms": args.stream_total_timeout_ms or args.total_timeout_ms,
                "targets": [
                    {"position": 0, "deployment_id": STREAM_DEPLOYMENT, "weight": 1}
                ],
            }
        )
        stream_key = key_row(STREAM_KEY_ID, STREAM_PROJECT, STREAM_TEAM)
        keys.append(stream_key)
        for scope in scopes:
            if scope == "team":
                limits.append(limit_row("team", STREAM_TEAM, args))
            elif scope == "project":
                limits.append(limit_row("project", STREAM_PROJECT, args))
            elif scope == "key":
                limits.append(limit_row("key", stream_key["key_id_b64"], args))

    prices = [
        {
            "provider": "openai_compatible",
            "provider_model": args.model,
            "capability": "text.chat",
            "input_micro_usd_per_mtok": args.price_input_micro_usd_per_mtok,
            "output_micro_usd_per_mtok": args.price_output_micro_usd_per_mtok,
            "cache_read_micro_usd_per_mtok": args.price_cache_read_micro_usd_per_mtok,
            "cache_write_micro_usd_per_mtok": args.price_cache_write_micro_usd_per_mtok,
        }
    ]

    return {
        "schema_major": 1,
        "schema_minor": 0,
        "revision": 1,
        "compiled_at": args.compiled_at,
        "organizations": [{"id": ORG, "request_body_retention": "off"}],
        "teams": teams,
        "projects": projects,
        "keys": keys,
        "credentials": credentials,
        "deployments": deployments,
        "routes": routes,
        "limits": limits,
        "prices": prices,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--snapshot", required=True)
    parser.add_argument("--token", required=True, help="token file for load key 0")
    parser.add_argument("--tokens", help="optional file with every load token")
    parser.add_argument("--stream-token", help="token file for the stream project key")
    parser.add_argument("--upstream", required=True, help="load mock address, host:port")
    parser.add_argument(
        "--stream-upstream", help="second mock address for the stream project"
    )
    parser.add_argument("--keys", type=int, default=1000)
    parser.add_argument("--deployments", type=int, default=8)
    parser.add_argument("--model", default="fixture-model")
    parser.add_argument("--rpm", type=int, default=1_000_000_000)
    parser.add_argument("--tpm", type=int, default=1_000_000_000_000_000)
    parser.add_argument("--max-concurrent", type=int, default=None)
    parser.add_argument("--limit-scopes", default="org,team,project,key")
    parser.add_argument("--per-try-timeout-ms", type=int, default=30_000)
    parser.add_argument("--total-timeout-ms", type=int, default=60_000)
    parser.add_argument("--stream-total-timeout-ms", type=int, default=None)
    parser.add_argument("--budget-micro-usd", type=int, default=None)
    parser.add_argument("--price-input-micro-usd-per-mtok", type=int, default=1_000_000)
    parser.add_argument("--price-output-micro-usd-per-mtok", type=int, default=1_000_000)
    parser.add_argument("--price-cache-read-micro-usd-per-mtok", type=int, default=0)
    parser.add_argument("--price-cache-write-micro-usd-per-mtok", type=int, default=0)
    parser.add_argument("--compiled-at", default="2026-12-16T00:00:00Z")
    args = parser.parse_args()

    if not 1 <= args.deployments <= 8:
        raise SystemExit("--deployments must be 1..8 (route target positions are 0..7)")
    if args.stream_upstream and not args.stream_token:
        raise SystemExit("--stream-upstream needs --stream-token")

    doc = build(args)
    with open(args.snapshot, "w", encoding="utf-8") as handle:
        json.dump(doc, handle)
        handle.write("\n")
    os.chmod(args.snapshot, 0o600)

    with open(args.token, "w", encoding="utf-8") as handle:
        handle.write(token_for_id(key_id_bytes(0)))
    os.chmod(args.token, 0o600)

    if args.tokens:
        with open(args.tokens, "w", encoding="utf-8") as handle:
            for index in range(args.keys):
                handle.write(token_for_id(key_id_bytes(index)) + "\n")
        os.chmod(args.tokens, 0o600)

    if args.stream_token:
        with open(args.stream_token, "w", encoding="utf-8") as handle:
            handle.write(token_for_id(STREAM_KEY_ID))
        os.chmod(args.stream_token, 0o600)

    print(
        json.dumps(
            {
                "snapshot": args.snapshot,
                "token": args.token,
                "stream_token": args.stream_token,
                "keys": args.keys,
                "deployments": args.deployments,
                "stream_project": bool(args.stream_upstream),
                "limits": len(doc["limits"]),
                "limit_scopes": args.limit_scopes,
                "budget_micro_usd": args.budget_micro_usd,
                "inflight_capacity": args.deployments * 256,
                "total_timeout_ms": args.total_timeout_ms,
                "stream_total_timeout_ms": (
                    args.stream_total_timeout_ms or args.total_timeout_ms
                )
                if args.stream_upstream
                else None,
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
