#!/usr/bin/env bash
# Phase 10 harness 2: 2,000 concurrent streams, then every client disconnects.
#
# Usage:
#   deploy/phase10/streams.sh [--out /path/to/result.json]
#   PHASE10_OUT=/path/to/result.json deploy/phase10/streams.sh
#
# Three phases, each with its own mock script:
#   warmup  a small stream burst, then a settle window. The gateway FD count
#           measured after the settle is the pre-test baseline, so the baseline
#           already contains every steady-state structure the process keeps.
#   gate    PHASE10_STREAMS concurrent streams held for PHASE10_HOLD_SECONDS.
#           ih-load drops every socket at the hold deadline, which is the
#           "all clients disconnect" event. Then:
#             * the mock must report zero live upstreams within 2 s,
#             * the gateway FD count must be back at the baseline within 10 s.
#   stall   the same disconnect against an upstream that sends headers and
#           then nothing (ih-mock Pace with a one hour interval). The library
#           also has Script::StallFirst, which never sends headers at all, but
#           the ih-mock binary has no flag for it, so this is the reachable
#           analogue. See the gap note in the result file.
#
# ih-load's stream mode holds one request per worker until the upstream closes
# and counts a client-side drop as an error, so exit code 1 with
# errors == streams is the expected outcome of every phase here.
#
# Environment:
#   PHASE10_OUT                 result file (default ./phase10-streams.json)
#   PHASE10_STREAMS             concurrent streams in the gate     (2000)
#   PHASE10_HOLD_SECONDS        how long the clients hold          (45)
#   PHASE10_PACE_MS             mock SSE chunk interval            (1000)
#   PHASE10_WARMUP_STREAMS      warmup concurrency                 (256)
#   PHASE10_WARMUP_SECONDS      warmup hold                        (10)
#   PHASE10_SETTLE_SECONDS      settle before the baseline         (15)
#   PHASE10_STALL_STREAMS       stall phase concurrency            (256)
#   PHASE10_STALL_SECONDS       stall phase hold, must be < 55     (20)
#   PHASE10_KEYS                virtual keys in the snapshot       (1000)
#   PHASE10_DEPLOYMENTS         deployments behind the route       (8)
#   PHASE10_SKIP_STALL=1        run only warmup and gate
#   PHASE10_FD_TIMEOUT_SECONDS  how long to wait for the FD count  (60)
#   PHASE10_LAB_HOST=1          declare the Phase 10 lab gate host
#   PHASE10_SKIP_BUILD=1        use the binaries already in target/release
#   PHASE10_KEEP_WORKDIR=1      keep logs and raw samples
#
# Nothing here binds a fixed port. Every listener is 127.0.0.1:0 and the
# address is read back out of the process log, so a developer's dev stack on
# 5432/5433/6379/8000/8080 is never touched.

set -euo pipefail

P10_SELF_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=deploy/phase10/lib.sh
source "${P10_SELF_DIR}/lib.sh"

OUT="${PHASE10_OUT:-./phase10-streams.json}"
while [[ $# -gt 0 ]]; do
    case "$1" in
        --out)
            OUT=${2:?--out needs a path}
            shift 2
            ;;
        -h | --help)
            sed -n '2,60p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
            exit 0
            ;;
        *)
            p10_die "unknown argument $1"
            ;;
    esac
done

STREAMS=${PHASE10_STREAMS:-2000}
HOLD=${PHASE10_HOLD_SECONDS:-45}
PACE_MS=${PHASE10_PACE_MS:-1000}
WARMUP_STREAMS=${PHASE10_WARMUP_STREAMS:-256}
WARMUP_SECONDS=${PHASE10_WARMUP_SECONDS:-10}
SETTLE_SECONDS=${PHASE10_SETTLE_SECONDS:-15}
STALL_STREAMS=${PHASE10_STALL_STREAMS:-256}
STALL_SECONDS=${PHASE10_STALL_SECONDS:-20}
KEYS=${PHASE10_KEYS:-1000}
DEPLOYMENTS=${PHASE10_DEPLOYMENTS:-8}
SKIP_STALL=${PHASE10_SKIP_STALL:-0}
FD_TIMEOUT=${PHASE10_FD_TIMEOUT_SECONDS:-60}

# The gateway stops reading an upstream after INTER_CHUNK_IDLE (60 s) without a
# chunk, so a stall phase held longer than that would be cancelled by the
# gateway rather than by the client.
if (( STALL_SECONDS >= 55 )); then
    p10_die "PHASE10_STALL_SECONDS must be below 55 (INTER_CHUNK_IDLE is 60 s)"
fi

CAPACITY=$((DEPLOYMENTS * 256))
if (( STREAMS > CAPACITY )); then
    p10_die "PHASE10_STREAMS=${STREAMS} needs more than ${DEPLOYMENTS} deployments (${CAPACITY} in-flight slots)"
fi

p10_workdir >/dev/null
WORKDIR=${P10_WORKDIR}
p10_trap
NOFILE=$(p10_raise_nofile)
EVENTS="${WORKDIR}/events.env"
: > "${EVENTS}"
p10_log "work directory ${WORKDIR}"
p10_log "nofile soft limit ${NOFILE}"

p10_build
LOAD=$(p10_bin ih-load)

# ---------------------------------------------------------------- samplers

fast_sampler() {
    local phase=$1
    local stats=$2
    local admin=$3
    local start now active inflight
    start=$(p10_now_ms)
    printf 't_ms,value\n' > "${WORKDIR}/${phase}_mock_active.csv"
    printf 't_ms,value\n' > "${WORKDIR}/${phase}_inflight.csv"
    while [[ -e "${WORKDIR}/${phase}.run" ]]; do
        now=$(( $(p10_now_ms) - start ))
        active=$(p10_mock_active "${stats}" 2>/dev/null || true)
        inflight=$(curl -fsS --max-time 2 "http://${admin}/metrics" 2>/dev/null \
            | awk '$1 == "ih_inflight_requests" { print $2; exit }' || true)
        if [[ -n "${active}" ]]; then
            printf '%s,%s\n' "${now}" "${active}" >> "${WORKDIR}/${phase}_mock_active.csv"
        fi
        if [[ -n "${inflight}" ]]; then
            printf '%s,%s\n' "${now}" "${inflight}" >> "${WORKDIR}/${phase}_inflight.csv"
        fi
        sleep 0.1
    done
}

slow_sampler() {
    local phase=$1
    local pid=$2
    local interval=$3
    local start now fd rss
    start=$(p10_now_ms)
    printf 't_ms,value\n' > "${WORKDIR}/${phase}_fd.csv"
    printf 't_ms,value\n' > "${WORKDIR}/${phase}_rss.csv"
    while [[ -e "${WORKDIR}/${phase}.run" ]]; do
        now=$(( $(p10_now_ms) - start ))
        fd=""
        rss=""
        fd=$(p10_fd_count "${pid}" 2>/dev/null || true)
        rss=$(p10_rss_kib "${pid}" 2>/dev/null || true)
        if [[ -n "${fd}" ]]; then
            printf '%s,%s\n' "${now}" "${fd}" >> "${WORKDIR}/${phase}_fd.csv"
        fi
        if [[ -n "${rss}" ]]; then
            printf '%s,%s\n' "${now}" "${rss}" >> "${WORKDIR}/${phase}_rss.csv"
        fi
        sleep "${interval}"
    done
}

peak_of() {
    awk -F, 'NR > 1 && $2 + 0 > m { m = $2 + 0 } END { print m + 0 }' "$1" 2>/dev/null || echo 0
}

# ------------------------------------------------------------- phase runner

# run_phase <name> <streams> <hold-seconds> [fd-baseline]
run_phase() {
    local name=$1
    local streams=$2
    local hold=$3
    local baseline=${4:-}
    local rss_before fd_baseline

    if [[ -n "${baseline}" ]]; then
        fd_baseline=${baseline}
    else
        fd_baseline=$(p10_fd_count "${P10_GW_PID}" 2>/dev/null || true)
        fd_baseline=${fd_baseline:-0}
    fi
    rss_before=$(p10_rss_kib "${P10_GW_PID}" 2>/dev/null || true)
    rss_before=${rss_before:-0}
    p10_log "phase ${name}: ${streams} streams, hold ${hold}s, fd baseline ${fd_baseline}, rss ${rss_before} KiB"

    touch "${WORKDIR}/${name}.run"
    fast_sampler "${name}" "${P10_MOCK_STATS}" "${P10_GW_ADMIN}" &
    local fast_pid=$!
    slow_sampler "${name}" "${P10_GW_PID}" 1 &
    local slow_pid=$!
    P10_EXTRA_PIDS+=("${fast_pid}" "${slow_pid}")

    local start_ms exit_code=0 drop_ms
    start_ms=$(p10_now_ms)
    p10_run $((hold + 300)) \
        "${WORKDIR}/${name}.txt" \
        "${WORKDIR}/${name}.err" \
        "${LOAD}" \
        --mode stream \
        --target "${P10_GW_PUBLIC}" \
        --concurrency "${streams}" \
        --seconds "${hold}" \
        --api-key "${TOKEN}" || exit_code=$?
    drop_ms=$(( $(p10_now_ms) - start_ms ))
    p10_log "phase ${name}: clients dropped at ${drop_ms} ms (ih-load exit ${exit_code})"

    # Mock live upstreams must reach zero. Measured from the moment ih-load
    # exited, which is at or after the last socket drop, so this is an upper
    # bound on the real cancellation latency.
    local zero_ms="none" poll_start active
    poll_start=$(p10_now_ms)
    while (( $(p10_now_ms) - poll_start < 30000 )); do
        active=$(p10_mock_active "${P10_MOCK_STATS}" 2>/dev/null || true)
        if [[ "${active}" == "0" ]]; then
            zero_ms=$(( $(p10_now_ms) - poll_start ))
            break
        fi
        sleep 0.1
    done
    p10_log "phase ${name}: mock live upstreams reached zero after ${zero_ms} ms"

    # Gateway FD count must return to the pre-test baseline.
    local back_ms="none" fd_after
    poll_start=$(p10_now_ms)
    while (( $(p10_now_ms) - poll_start < FD_TIMEOUT * 1000 )); do
        fd_after=$(p10_fd_count "${P10_GW_PID}" 2>/dev/null || true)
        fd_after=${fd_after:-0}
        if (( fd_after <= fd_baseline )); then
            back_ms=$(( $(p10_now_ms) - poll_start ))
            break
        fi
        sleep 0.25
    done
    p10_log "phase ${name}: fd ${fd_after:-unknown} (baseline ${fd_baseline}) back after ${back_ms} ms"

    rm -f "${WORKDIR}/${name}.run"
    wait "${fast_pid}" 2>/dev/null || true
    wait "${slow_pid}" 2>/dev/null || true

    local rss_after active_peak inflight_peak fd_peak rss_peak
    rss_after=$(p10_rss_kib "${P10_GW_PID}" 2>/dev/null || true)
    rss_after=${rss_after:-0}
    active_peak=$(peak_of "${WORKDIR}/${name}_mock_active.csv")
    inflight_peak=$(peak_of "${WORKDIR}/${name}_inflight.csv")
    fd_peak=$(peak_of "${WORKDIR}/${name}_fd.csv")
    rss_peak=$(peak_of "${WORKDIR}/${name}_rss.csv")

    p10_kv "${EVENTS}" "${name}_streams=${streams}"
    p10_kv "${EVENTS}" "${name}_hold_seconds=${hold}"
    p10_kv "${EVENTS}" "${name}_exit=${exit_code}"
    p10_kv "${EVENTS}" "${name}_drop_at_ms=${drop_ms}"
    p10_kv "${EVENTS}" "${name}_mock_active_peak=${active_peak}"
    p10_kv "${EVENTS}" "${name}_inflight_peak=${inflight_peak}"
    p10_kv "${EVENTS}" "${name}_mock_zero_after_ms=${zero_ms}"
    p10_kv "${EVENTS}" "${name}_fd_baseline=${fd_baseline}"
    p10_kv "${EVENTS}" "${name}_fd_peak=${fd_peak}"
    p10_kv "${EVENTS}" "${name}_fd_after=${fd_after:-0}"
    p10_kv "${EVENTS}" "${name}_fd_back_after_ms=${back_ms}"
    p10_kv "${EVENTS}" "${name}_rss_before_kib=${rss_before}"
    p10_kv "${EVENTS}" "${name}_rss_peak_kib=${rss_peak}"
    p10_kv "${EVENTS}" "${name}_rss_after_kib=${rss_after}"
}

boot_pair() {
    local tag=$1
    shift
    p10_start_mock "${WORKDIR}/mock_${tag}.log" \
        --bind 127.0.0.1:0 \
        --stats-bind 127.0.0.1:0 \
        --no-record \
        "$@"
    p10_log "mock ${tag} on ${P10_MOCK_ADDR} stats ${P10_MOCK_STATS}"
    SNAPSHOT="${WORKDIR}/snapshot_${tag}.json"
    TOKEN_FILE="${WORKDIR}/token_${tag}"
    p10_mksnapshot "${SNAPSHOT}" "${TOKEN_FILE}" "${P10_MOCK_ADDR}" \
        --keys "${KEYS}" \
        --deployments "${DEPLOYMENTS}" \
        --total-timeout-ms $(( (HOLD + 600) * 1000 )) \
        > "${WORKDIR}/snapshot_${tag}.summary.json"
    p10_start_gateway "${WORKDIR}/gw_${tag}.log" "${SNAPSHOT}"
    p10_log "gateway ${tag} public ${P10_GW_PUBLIC} admin ${P10_GW_ADMIN}"
    p10_wait_ready "${P10_GW_ADMIN}" || p10_die "gateway ${tag} never became ready"
    TOKEN=$(cat "${TOKEN_FILE}")
}

# ------------------------------------------------------- warmup + gate phase

LONGEST=$((HOLD > WARMUP_SECONDS ? HOLD : WARMUP_SECONDS))
PACE_CHUNKS=$((LONGEST * 1000 / PACE_MS + 120))

boot_pair pace --pace-ms "${PACE_MS}" --pace-chunks "${PACE_CHUNKS}"
run_phase warmup "${WARMUP_STREAMS}" "${WARMUP_SECONDS}"

p10_log "settling ${SETTLE_SECONDS}s before the pre-test baseline"
sleep "${SETTLE_SECONDS}"
BASELINE=$(p10_fd_count "${P10_GW_PID}" 2>/dev/null || true)
BASELINE=${BASELINE:-0}
p10_log "pre-test fd baseline ${BASELINE}"

run_phase gate "${STREAMS}" "${HOLD}" "${BASELINE}"

p10_scrape_metrics "${P10_GW_ADMIN}" "${WORKDIR}/metrics_final.txt" || true
p10_stop_gateway
p10_stop_mock

# ---------------------------------------------------------------- stall phase

if [[ "${SKIP_STALL}" != "1" ]]; then
    boot_pair stall --pace-ms 3600000 --pace-chunks 1
    run_phase stall "${STALL_STREAMS}" "${STALL_SECONDS}"
    p10_stop_gateway
    p10_stop_mock
fi

# ------------------------------------------------------------------- report

python3 - "${WORKDIR}/params.json" <<PY
import json, sys
params = {
    "nofile_soft": ${NOFILE},
    "streams": ${STREAMS},
    "hold_seconds": ${HOLD},
    "pace_ms": ${PACE_MS},
    "pace_chunks": ${PACE_CHUNKS},
    "warmup_streams": ${WARMUP_STREAMS},
    "warmup_seconds": ${WARMUP_SECONDS},
    "settle_seconds": ${SETTLE_SECONDS},
    "stall_streams": ${STALL_STREAMS},
    "stall_seconds": ${STALL_SECONDS},
    "keys": ${KEYS},
    "deployments": ${DEPLOYMENTS},
    "inflight_capacity": ${CAPACITY},
    "inter_chunk_idle_seconds": 60,
    "stall_gap_note": (
        "ih-mock's library has Script::StallFirst (never sends headers) but the "
        "binary exposes no flag for it, so the stall phase uses Pace with a one "
        "hour interval: headers, then nothing. That still exercises client "
        "disconnect cancelling an idle upstream read."
    ),
    "drop_note": (
        "Timings are measured from the moment ih-load exited, which is at or "
        "after the last client socket drop, so they are upper bounds."
    ),
}
with open(sys.argv[1], "w", encoding="utf-8") as handle:
    json.dump(params, handle, indent=2)
PY

python3 "${P10_SELF_DIR}/report.py" \
    --harness streams \
    --workdir "${WORKDIR}" \
    --out "${OUT}"

p10_log "result file ${OUT}"
