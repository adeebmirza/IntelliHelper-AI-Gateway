#!/usr/bin/env bash
# CI smoke: 300 non-stream requests/s for 15s against ih-mock.
# The gateway loads a mode-0600 snapshot and ih-load sends that virtual key.
# Passes when ih-load exits 0 (no 5xx, in-process overhead p99 le < 0.015).
# This is not the lab gate. Do not write docs/perf/phase1.md from this script.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$root"

cargo build --locked --release -p ih-gateway -p ih-mock -p ih-load

tmpdir=$(mktemp -d)
mock_pid=""
gateway_pid=""
cleanup() {
    if [[ -n "${gateway_pid}" ]]; then
        kill "${gateway_pid}" 2>/dev/null || true
        wait "${gateway_pid}" 2>/dev/null || true
    fi
    if [[ -n "${mock_pid}" ]]; then
        kill "${mock_pid}" 2>/dev/null || true
        wait "${mock_pid}" 2>/dev/null || true
    fi
    rm -rf "${tmpdir}"
}
trap cleanup EXIT

openssl rand -base64 32 > "${tmpdir}/master.key"
chmod 600 "${tmpdir}/master.key"

"${root}/target/release/ih-mock" \
    --bind 127.0.0.1:0 \
    --body-file "${root}/contracts/fixtures/openai/chat_non_stream.json" \
    > "${tmpdir}/mock.log" 2>&1 &
mock_pid=$!

mock_addr=""
for _ in $(seq 1 50); do
    if [[ -s "${tmpdir}/mock.log" ]] && grep -q "listening on" "${tmpdir}/mock.log"; then
        mock_addr=$(sed -n 's/.*listening on //p' "${tmpdir}/mock.log" | head -n 1)
        break
    fi
    if ! kill -0 "${mock_pid}" 2>/dev/null; then
        echo "ih-mock exited before it listened" >&2
        cat "${tmpdir}/mock.log" >&2
        exit 1
    fi
    sleep 0.1
done
if [[ -z "${mock_addr}" ]]; then
    echo "ih-mock did not listen" >&2
    cat "${tmpdir}/mock.log" >&2
    exit 1
fi

python3 - "${tmpdir}" "${mock_addr}" <<'PY'
import base64, hashlib, json, os, sys
tmpdir, mock_addr = sys.argv[1], sys.argv[2]
secret = bytes([0x22]) * 32
keys = []
token = ""
for index in range(1000):
    key_id = index.to_bytes(16, "big")
    encoded = (
        "ihk_test_"
        + base64.b32encode(key_id).decode().rstrip("=")
        + "_"
        + base64.b32encode(secret).decode().rstrip("=")
    )
    if index == 0:
        token = encoded
    keys.append(
        {
            "key_id_b64": base64.b64encode(key_id).decode(),
            "org_id": "00000000-0000-0000-0000-000000000001",
            "team_id": "00000000-0000-0000-0000-000000000002",
            "project_id": "00000000-0000-0000-0000-000000000003",
            "project_ids": ["00000000-0000-0000-0000-000000000003"],
            "prefix": "ihk_test_",
            "secret_hash_b64": base64.b64encode(hashlib.sha256(secret).digest()).decode(),
            "model_allowlist": None,
            "expires_at": None,
        }
    )
doc = {
    "schema_major": 1,
    "schema_minor": 0,
    "revision": 1,
    "compiled_at": "2026-12-16T00:00:00Z",
    "organizations": [
        {"id": "00000000-0000-0000-0000-000000000001", "request_body_retention": "off"}
    ],
    "teams": [
        {
            "id": "00000000-0000-0000-0000-000000000002",
            "org_id": "00000000-0000-0000-0000-000000000001",
        }
    ],
    "projects": [
        {
            "id": "00000000-0000-0000-0000-000000000003",
            "org_id": "00000000-0000-0000-0000-000000000001",
            "team_id": "00000000-0000-0000-0000-000000000002",
            "environment": "development",
            "ip_allowlist": [],
        }
    ],
    "keys": keys,
    "credentials": [
        {
            "id": "00000000-0000-0000-0000-000000000004",
            "org_id": "00000000-0000-0000-0000-000000000001",
            "provider": "openai_compatible",
            "base_url": f"http://{mock_addr}/v1",
            "server_name": "127.0.0.1",
            "pinned_addr": mock_addr,
            "secret": "ci-upstream",
            "anthropic_version_default": "2023-06-01",
        }
    ],
    "deployments": [
        {
            "id": "00000000-0000-0000-0000-000000000005",
            "org_id": "00000000-0000-0000-0000-000000000001",
            "credential_id": "00000000-0000-0000-0000-000000000004",
            "provider_model": "fixture-model",
            "capability": "text.chat",
            "family": "openai",
        }
    ],
    "routes": [
        {
            "project_id": "00000000-0000-0000-0000-000000000003",
            "public_model": "fixture-model",
            "capability": "text.chat",
            "strategy": "priority",
            "max_attempts": 1,
            "per_try_timeout_ms": 30000,
            "total_timeout_ms": 60000,
            "targets": [
                {
                    "position": 0,
                    "deployment_id": "00000000-0000-0000-0000-000000000005",
                    "weight": 1,
                }
            ],
        }
    ],
    "limits": [
        {
            "scope_type": "org",
            "scope_id": "00000000-0000-0000-0000-000000000001",
            "rpm": 100000000,
            "tpm": 100000000,
            "max_concurrent": None,
            "budget_day_micro_usd": None,
            "budget_month_micro_usd": None,
        }
    ],
    "prices": [],
}
path = os.path.join(tmpdir, "snapshot.json")
with open(path, "w", encoding="utf-8") as handle:
    json.dump(doc, handle)
    handle.write("\n")
os.chmod(path, 0o600)
token_path = os.path.join(tmpdir, "token")
with open(token_path, "w", encoding="utf-8") as handle:
    handle.write(token)
os.chmod(token_path, 0o600)
PY
token=$(cat "${tmpdir}/token")

IH_MASTER_KEY_FILE="${tmpdir}/master.key" \
IH_BIND=127.0.0.1:0 \
IH_ADMIN_BIND=127.0.0.1:0 \
IH_REPLICA_COUNT=1 \
IH_SNAPSHOT_DEV=1 \
IH_SNAPSHOT_PATH="${tmpdir}/snapshot.json" \
IH_REQUEST_LOG_SAMPLE=1 \
    "${root}/target/release/ih-gateway" > "${tmpdir}/gateway.log" 2>&1 &
gateway_pid=$!

public_addr=""
admin_addr=""
for _ in $(seq 1 100); do
    if grep -q "listening on" "${tmpdir}/gateway.log"; then
        public_addr=$(sed -n 's/.*listening on \([^ ]*\) admin.*/\1/p' "${tmpdir}/gateway.log" | head -n 1)
        admin_addr=$(sed -n 's/.* admin //p' "${tmpdir}/gateway.log" | head -n 1)
        break
    fi
    if ! kill -0 "${gateway_pid}" 2>/dev/null; then
        echo "ih-gateway exited before it listened" >&2
        cat "${tmpdir}/gateway.log" >&2
        exit 1
    fi
    sleep 0.1
done
if [[ -z "${public_addr}" || -z "${admin_addr}" ]]; then
    echo "ih-gateway did not listen" >&2
    cat "${tmpdir}/gateway.log" >&2
    exit 1
fi

ready=0
for _ in $(seq 1 100); do
    if curl -fsS "http://${admin_addr}/readyz" >/dev/null 2>&1; then
        ready=1
        break
    fi
    if ! kill -0 "${gateway_pid}" 2>/dev/null; then
        echo "ih-gateway exited before it was ready" >&2
        cat "${tmpdir}/gateway.log" >&2
        exit 1
    fi
    sleep 0.1
done
if [[ "${ready}" -ne 1 ]]; then
    echo "ih-gateway did not become ready" >&2
    cat "${tmpdir}/gateway.log" >&2
    exit 1
fi

"${root}/target/release/ih-load" \
    --target "${public_addr}" \
    --metrics "${admin_addr}" \
    --rps 300 \
    --seconds 15 \
    --concurrency 32 \
    --body-bytes 1024 \
    --api-key "${token}"
for counter in ih_usage_dropped_total ih_request_metadata_dropped_total; do
    dropped=$(curl -fsS "http://${admin_addr}/metrics" | awk -v name="${counter}" '$1 == name {print $2}')
    if [[ "${dropped}" != "0" ]]; then
        echo "${counter}=${dropped}" >&2
        exit 1
    fi
done
