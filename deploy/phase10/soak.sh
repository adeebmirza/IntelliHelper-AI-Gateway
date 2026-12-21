#!/usr/bin/env bash
# Phase 10 harness 3: the two hour soak.
#
# Usage:
#   deploy/phase10/soak.sh [--out /path/to/result.json]
#   PHASE10_OUT=/path/to/result.json PHASE10_SOAK_SECONDS=300 deploy/phase10/soak.sh
#
# 500 non-stream requests/s plus 200 concurrent streams against one gateway
# process, for PHASE10_SOAK_SECONDS (default 7200 = the Phase 10 bar).
#
# ih-load sends both the load and the streams to /v1/chat/completions with the
# same model, so the only thing that can separate them is the virtual key's
# project. The harness therefore writes a two-project snapshot:
#   * the load key's project routes to a mock with a fixed 1 KiB body,
#   * the stream key's project routes to a mock running the Pace script, one
#     SSE chunk per second, for the whole soak.
# Both mocks run for the entire soak and neither records request bodies.
#
# RSS and the gateway FD count are sampled every PHASE10_SAMPLE_SECONDS. The
# Phase 10 bar is RSS growth below 50 MiB measured from t=600 s; a run shorter
# than 10 minutes falls back to a mid-run baseline and is labelled
# gate_applicable=false in the result file.
#
# IMPORTANT: without IH_DATABASE_URL the usage task keeps every request id in
# an in-process HashSet, so RSS growth measures that store rather than a leak.
# A 2 hour soak at 500 RPS is 3.6M ids. Pass PHASE10_DATABASE_URL for the real
# gate; the result file records whether one was set.
#
# Environment:
#   PHASE10_OUT               result file (default ./phase10-soak.json)
#   PHASE10_SOAK_SECONDS      soak duration                   (7200)
#   PHASE10_RPS               non-stream rate                 (500)
#   PHASE10_LOAD_CONCURRENCY  ih-load workers for the load    (64)
#   PHASE10_STREAMS           concurrent streams              (200)
#   PHASE10_PACE_MS           stream chunk interval           (1000)
#   PHASE10_SAMPLE_SECONDS    RSS/FD sample interval          (10)
#   PHASE10_KEYS              virtual keys in the snapshot    (1000)
#   PHASE10_BODY_BYTES        non-stream request body         (1024)
#   PHASE10_RESPONSE_BYTES    mock response fixture           (1024)
#   PHASE10_DATABASE_URL      exported as IH_DATABASE_URL
#   PHASE10_REDIS_URL         exported as IH_REDIS_URL
#   PHASE10_REQUEST_LOG_SAMPLE exported as IH_REQUEST_LOG_SAMPLE (1)
#   PHASE10_LAB_HOST=1        declare the Phase 10 lab gate host
#   PHASE10_SKIP_BUILD=1      use the binaries already in target/release
#   PHASE10_KEEP_WORKDIR=1    keep logs and raw samples
#
# Nothing here binds a fixed port. Every listener is 127.0.0.1:0 and the
# address is read back out of the process log, so a developer's dev stack on
# 5432/5433/6379/8000/8080 is never touched.

set -euo pipefail

P10_SELF_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=deploy/phase10/lib.sh
source "${P10_SELF_DIR}/lib.sh"

OUT="${PHASE10_OUT:-./phase10-soak.json}"
while [[ $# -gt 0 ]]; do
    case "$1" in
        --out)
            OUT=${2:?--out needs a path}
            shift 2
            ;;
        -h | --help)
            sed -n '2,70p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
            exit 0
            ;;
        *)
            p10_die "unknown argument $1"
            ;;
    esac
done

DURATION=${PHASE10_SOAK_SECONDS:-7200}
RPS=${PHASE10_RPS:-500}
LOAD_CONCURRENCY=${PHASE10_LOAD_CONCURRENCY:-64}
STREAMS=${PHASE10_STREAMS:-200}
PACE_MS=${PHASE10_PACE_MS:-1000}
SAMPLE_SECONDS=${PHASE10_SAMPLE_SECONDS:-10}
KEYS=${PHASE10_KEYS:-1000}
BODY_BYTES=${PHASE10_BODY_BYTES:-1024}
RESPONSE_BYTES=${PHASE10_RESPONSE_BYTES:-1024}

if (( STREAMS > 256 )); then
    p10_die "PHASE10_STREAMS=${STREAMS} exceeds the 256 in-flight slots of the single stream deployment"
fi

p10_workdir >/dev/null
WORKDIR=${P10_WORKDIR}
p10_trap
NOFILE=$(p10_raise_nofile)
EVENTS="${WORKDIR}/events.env"
: > "${EVENTS}"
p10_log "work directory ${WORKDIR}"
p10_log "soak ${DURATION}s, ${RPS} RPS, ${STREAMS} streams"
p10_log "nofile soft limit ${NOFILE}"

p10_build
LOAD=$(p10_bin ih-load)

FIXTURE="${WORKDIR}/response.json"
p10_write_fixture "${FIXTURE}" "${RESPONSE_BYTES}"

PACE_CHUNKS=$((DURATION * 1000 / PACE_MS + 600))

# Load mock first; its process and address are stashed because the shared
# helpers only remember the most recently started mock.
p10_start_mock "${WORKDIR}/mock_load.log" \
    --bind 127.0.0.1:0 \
    --stats-bind 127.0.0.1:0 \
    --no-record \
    --body-file "${FIXTURE}"
LOAD_MOCK_PID=${P10_MOCK_PID}
LOAD_MOCK_ADDR=${P10_MOCK_ADDR}
P10_EXTRA_PIDS+=("${LOAD_MOCK_PID}")
p10_log "load mock on ${LOAD_MOCK_ADDR}"

p10_start_mock "${WORKDIR}/mock_stream.log" \
    --bind 127.0.0.1:0 \
    --stats-bind 127.0.0.1:0 \
    --no-record \
    --pace-ms "${PACE_MS}" \
    --pace-chunks "${PACE_CHUNKS}"
STREAM_MOCK_ADDR=${P10_MOCK_ADDR}
STREAM_MOCK_STATS=${P10_MOCK_STATS}
p10_log "stream mock on ${STREAM_MOCK_ADDR} stats ${STREAM_MOCK_STATS}"

SNAPSHOT="${WORKDIR}/snapshot.json"
TOKEN_FILE="${WORKDIR}/token"
STREAM_TOKEN_FILE="${WORKDIR}/token_stream"
p10_mksnapshot "${SNAPSHOT}" "${TOKEN_FILE}" "${LOAD_MOCK_ADDR}" \
    --stream-upstream "${STREAM_MOCK_ADDR}" \
    --stream-token "${STREAM_TOKEN_FILE}" \
    --keys "${KEYS}" \
    --deployments 1 \
    --total-timeout-ms $(( (DURATION + 600) * 1000 )) \
    --stream-total-timeout-ms $(( (DURATION + 600) * 1000 )) \
    > "${WORKDIR}/snapshot.summary.json"

p10_start_gateway "${WORKDIR}/gw.log" "${SNAPSHOT}"
p10_log "gateway public ${P10_GW_PUBLIC} admin ${P10_GW_ADMIN}"
p10_wait_ready "${P10_GW_ADMIN}" || p10_die "gateway never became ready"

TOKEN=$(cat "${TOKEN_FILE}")
STREAM_TOKEN=$(cat "${STREAM_TOKEN_FILE}")

p10_scrape_metrics "${P10_GW_ADMIN}" "${WORKDIR}/metrics_start.txt" || true
p10_kv "${EVENTS}" "rss_at_ready_kib=$(p10_rss_kib "${P10_GW_PID}" 2>/dev/null || echo 0)"

# ------------------------------------------------------------------ sampler

soak_sampler() {
    local pid=$1
    local interval=$2
    local stats=$3
    local start now rss fd active
    start=$(p10_now_ms)
    printf 't_ms,value\n' > "${WORKDIR}/rss.csv"
    printf 't_ms,value\n' > "${WORKDIR}/fd.csv"
    printf 't_ms,value\n' > "${WORKDIR}/stream_active.csv"
    while [[ -e "${WORKDIR}/soak.run" ]]; do
        now=$(( $(p10_now_ms) - start ))
        rss=$(p10_rss_kib "${pid}" 2>/dev/null || true)
        fd=$(p10_fd_count "${pid}" 2>/dev/null || true)
        active=$(p10_mock_active "${stats}" 2>/dev/null || true)
        if [[ -n "${rss}" ]]; then
            printf '%s,%s\n' "${now}" "${rss}" >> "${WORKDIR}/rss.csv"
        fi
        if [[ -n "${fd}" ]]; then
            printf '%s,%s\n' "${now}" "${fd}" >> "${WORKDIR}/fd.csv"
        fi
        if [[ -n "${active}" ]]; then
            printf '%s,%s\n' "${now}" "${active}" >> "${WORKDIR}/stream_active.csv"
        fi
        sleep "${interval}"
    done
}

touch "${WORKDIR}/soak.run"
soak_sampler "${P10_GW_PID}" "${SAMPLE_SECONDS}" "${STREAM_MOCK_STATS}" &
SAMPLER_PID=$!
P10_EXTRA_PIDS+=("${SAMPLER_PID}")

# ------------------------------------------------------------------ clients

DEADLINE=$((DURATION * 6 + 600))

p10_log "starting the stream client (${STREAMS} streams held for ${DURATION}s)"
p10_run "${DEADLINE}" \
    "${WORKDIR}/streams.txt" \
    "${WORKDIR}/streams.err" \
    "${LOAD}" \
    --mode stream \
    --target "${P10_GW_PUBLIC}" \
    --concurrency "${STREAMS}" \
    --seconds "${DURATION}" \
    --api-key "${STREAM_TOKEN}" &
STREAMS_PID=$!
P10_EXTRA_PIDS+=("${STREAMS_PID}")

p10_log "starting the load client (${RPS} RPS for ${DURATION}s)"
p10_run "${DEADLINE}" \
    "${WORKDIR}/load.txt" \
    "${WORKDIR}/load.err" \
    "${LOAD}" \
    --target "${P10_GW_PUBLIC}" \
    --metrics "${P10_GW_ADMIN}" \
    --rps "${RPS}" \
    --seconds "${DURATION}" \
    --concurrency "${LOAD_CONCURRENCY}" \
    --body-bytes "${BODY_BYTES}" \
    --api-key "${TOKEN}" &
LOAD_PID=$!
P10_EXTRA_PIDS+=("${LOAD_PID}")

streams_exit=0
wait "${STREAMS_PID}" || streams_exit=$?
load_exit=0
wait "${LOAD_PID}" || load_exit=$?
p10_log "clients finished: load exit ${load_exit}, streams exit ${streams_exit}"

rm -f "${WORKDIR}/soak.run"
wait "${SAMPLER_PID}" 2>/dev/null || true

p10_scrape_metrics "${P10_GW_ADMIN}" "${WORKDIR}/metrics_final.txt" || true
p10_kv "${EVENTS}" "load_exit=${load_exit}"
p10_kv "${EVENTS}" "streams_exit=${streams_exit}"
p10_kv "${EVENTS}" "rss_at_end_kib=$(p10_rss_kib "${P10_GW_PID}" 2>/dev/null || echo 0)"
p10_kv "${EVENTS}" "fd_at_end=$(p10_fd_count "${P10_GW_PID}" 2>/dev/null || echo 0)"
p10_kv "${EVENTS}" "stream_active_at_end=$(p10_mock_active "${STREAM_MOCK_STATS}" 2>/dev/null || echo 0)"

# ------------------------------------------------------------------- report

if [[ -n "${PHASE10_DATABASE_URL:-}" ]]; then
    DB_SET="true"
else
    DB_SET="false"
fi
if [[ -n "${PHASE10_REDIS_URL:-}" ]]; then
    REDIS_SET="true"
else
    REDIS_SET="false"
fi

python3 - "${WORKDIR}/params.json" <<PY
import json, sys
params = {
    "nofile_soft": ${NOFILE},
    "seconds": ${DURATION},
    "rps": ${RPS},
    "load_concurrency": ${LOAD_CONCURRENCY},
    "streams": ${STREAMS},
    "pace_ms": ${PACE_MS},
    "pace_chunks": ${PACE_CHUNKS},
    "sample_seconds": ${SAMPLE_SECONDS},
    "keys": ${KEYS},
    "body_bytes": ${BODY_BYTES},
    "response_bytes": ${RESPONSE_BYTES},
    "database_url_set": ${DB_SET},
    "redis_url_set": ${REDIS_SET},
    "request_log_sample": "${PHASE10_REQUEST_LOG_SAMPLE:-1}",
    "rss_budget_mib": 50,
    "rss_baseline_rule": "t=600s",
}
with open(sys.argv[1], "w", encoding="utf-8") as handle:
    json.dump(params, handle, indent=2)
PY

python3 "${P10_SELF_DIR}/report.py" \
    --harness soak \
    --workdir "${WORKDIR}" \
    --out "${OUT}"

p10_log "result file ${OUT}"
