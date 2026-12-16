#!/usr/bin/env bash
# CI smoke for Phase 1: 300 non-stream requests/s for 15s against ih-mock.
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

IH_MASTER_KEY_FILE="${tmpdir}/master.key" \
IH_BIND=127.0.0.1:0 \
IH_ADMIN_BIND=127.0.0.1:0 \
IH_BENCH_OPEN=1 \
IH_UPSTREAM_BASE_URL="http://${mock_addr}/v1" \
IH_UPSTREAM_API_KEY=ci-upstream \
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
    --body-bytes 1024
