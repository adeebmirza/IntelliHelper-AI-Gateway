#!/usr/bin/env bash
# Phase 10 harness 1: the non-stream lab gate and the body-size curve.
#
# Usage:
#   deploy/phase10/nonstream.sh [--out /path/to/result.json]
#   PHASE10_OUT=/path/to/result.json deploy/phase10/nonstream.sh
#
# What it does, per body size:
#   1. boots ih-mock on 127.0.0.1:0 with a fixed 1 KiB response fixture,
#   2. writes a dev snapshot whose N deployments all pin that mock and whose
#      limits sit far above the offered load,
#   3. boots ih-gateway on 127.0.0.1:0 with that snapshot,
#   4. runs ih-load straight at the mock (the external-TTFB baseline),
#   5. runs ih-load at the gateway,
#   6. scrapes /metrics and records the in-process overhead histogram.
#
# The baseline run in step 4 exits 1 by design: ih-load gates itself on the
# gateway overhead histogram it scrapes at the end of a run, and a client that
# bypasses the gateway leaves that histogram empty. Only its TTFB percentiles
# are used. The result file records the exit code and says so.
#
# The gate row is the 1 KiB body. The 100 KiB and 1 MiB rows are the published
# curve and are not gated. Body size is the *request* body: ih-load's
# --body-bytes, which is what the gateway reads, scans, and forwards. The
# response is the same 1 KiB fixture for every row.
#
# Environment:
#   PHASE10_OUT              result file (default ./phase10-nonstream.json)
#   PHASE10_RPS              offered rate for the gate row      (2000)
#   PHASE10_SECONDS          duration for the gate row          (60)
#   PHASE10_CONCURRENCY      ih-load workers                    (512)
#   PHASE10_KEYS             virtual keys in the snapshot       (1000)
#   PHASE10_DEPLOYMENTS      deployments behind the route       (8)
#   PHASE10_SIZES            body sizes, space separated        ("1024 102400 1048576")
#   PHASE10_CURVE_RPS        offered rate for non-gate rows     (= PHASE10_RPS)
#   PHASE10_CURVE_SECONDS    duration for non-gate rows         (= PHASE10_SECONDS)
#   PHASE10_SKIP_CURVE=1     run only the 1 KiB gate row
#   PHASE10_SKIP_DIRECT=1    skip the direct-to-mock TTFB baseline
#   PHASE10_RESPONSE_BYTES   mock response fixture size         (1024)
#   PHASE10_LAB_HOST=1       declare the Phase 10 lab gate host
#   PHASE10_SKIP_BUILD=1     use the binaries already in target/release
#   PHASE10_KEEP_WORKDIR=1   keep logs and raw samples
#
# Nothing here binds a fixed port. Every listener is 127.0.0.1:0 and the
# address is read back out of the process log, so a developer's dev stack on
# 5432/5433/6379/8000/8080 is never touched.

set -euo pipefail

P10_SELF_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=deploy/phase10/lib.sh
source "${P10_SELF_DIR}/lib.sh"

OUT="${PHASE10_OUT:-./phase10-nonstream.json}"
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

RPS=${PHASE10_RPS:-2000}
SECONDS_=${PHASE10_SECONDS:-60}
CONCURRENCY=${PHASE10_CONCURRENCY:-512}
KEYS=${PHASE10_KEYS:-1000}
DEPLOYMENTS=${PHASE10_DEPLOYMENTS:-8}
SIZES=${PHASE10_SIZES:-"1024 102400 1048576"}
CURVE_RPS=${PHASE10_CURVE_RPS:-$RPS}
CURVE_SECONDS=${PHASE10_CURVE_SECONDS:-$SECONDS_}
RESPONSE_BYTES=${PHASE10_RESPONSE_BYTES:-1024}
SKIP_CURVE=${PHASE10_SKIP_CURVE:-0}
SKIP_DIRECT=${PHASE10_SKIP_DIRECT:-0}

if [[ "${SKIP_CURVE}" == "1" ]]; then
    SIZES="1024"
fi

p10_workdir >/dev/null
WORKDIR=${P10_WORKDIR}
p10_trap
NOFILE=$(p10_raise_nofile)
p10_log "work directory ${WORKDIR}"
p10_log "nofile soft limit ${NOFILE}"

p10_build
LOAD=$(p10_bin ih-load)

FIXTURE="${WORKDIR}/response.json"
p10_write_fixture "${FIXTURE}" "${RESPONSE_BYTES}"

# A 2,000 RPS row with a 1 MiB body is bounded by loopback throughput, not by
# the gateway. The deadline is generous so an unachievable row is reported as
# a timeout instead of hanging a lab runner.
deadline_for() {
    local seconds=$1
    printf '%s' $((seconds * 6 + 300))
}

runs_json=""
index=0
for size in ${SIZES}; do
    role="curve"
    row_rps=${CURVE_RPS}
    row_seconds=${CURVE_SECONDS}
    if [[ "${size}" == "1024" ]]; then
        role="gate"
        row_rps=${RPS}
        row_seconds=${SECONDS_}
    fi
    p10_log "row ${index}: body ${size} B, role ${role}, ${row_rps} RPS for ${row_seconds}s"

    p10_start_mock "${WORKDIR}/mock_${index}.log" \
        --bind 127.0.0.1:0 \
        --stats-bind 127.0.0.1:0 \
        --no-record \
        --body-file "${FIXTURE}"
    p10_log "mock on ${P10_MOCK_ADDR} stats ${P10_MOCK_STATS}"

    SNAPSHOT="${WORKDIR}/snapshot_${index}.json"
    TOKEN_FILE="${WORKDIR}/token_${index}"
    p10_mksnapshot "${SNAPSHOT}" "${TOKEN_FILE}" "${P10_MOCK_ADDR}" \
        --keys "${KEYS}" \
        --deployments "${DEPLOYMENTS}" \
        --total-timeout-ms $((row_seconds * 1000 + 600000)) \
        > "${WORKDIR}/snapshot_${index}.summary.json"

    p10_start_gateway "${WORKDIR}/gw_${index}.log" "${SNAPSHOT}"
    p10_log "gateway public ${P10_GW_PUBLIC} admin ${P10_GW_ADMIN}"
    p10_wait_ready "${P10_GW_ADMIN}" || p10_die "gateway never became ready"

    TOKEN=$(cat "${TOKEN_FILE}")
    LIMIT=$(deadline_for "${row_seconds}")

    direct_exit="null"
    if [[ "${SKIP_DIRECT}" != "1" ]]; then
        p10_log "direct-to-mock baseline"
        direct_exit=0
        p10_run "${LIMIT}" \
            "${WORKDIR}/direct_${index}.txt" \
            "${WORKDIR}/direct_${index}.err" \
            "${LOAD}" \
            --target "${P10_MOCK_ADDR}" \
            --metrics "${P10_GW_ADMIN}" \
            --rps "${row_rps}" \
            --seconds "${row_seconds}" \
            --concurrency "${CONCURRENCY}" \
            --body-bytes "${size}" || direct_exit=$?
    fi

    p10_log "gateway run"
    gw_exit=0
    p10_run "${LIMIT}" \
        "${WORKDIR}/gw_${index}.txt" \
        "${WORKDIR}/gw_${index}.err" \
        "${LOAD}" \
        --target "${P10_GW_PUBLIC}" \
        --metrics "${P10_GW_ADMIN}" \
        --rps "${row_rps}" \
        --seconds "${row_seconds}" \
        --concurrency "${CONCURRENCY}" \
        --body-bytes "${size}" \
        --api-key "${TOKEN}" || gw_exit=$?

    p10_scrape_metrics "${P10_GW_ADMIN}" "${WORKDIR}/metrics_${index}.txt" || true

    runs_json+="{\"role\":\"${role}\",\"body_bytes\":${size},\"rps\":${row_rps},\"seconds\":${row_seconds},\"concurrency\":${CONCURRENCY},\"keys\":${KEYS},\"deployments\":${DEPLOYMENTS},\"gw_exit\":${gw_exit},\"direct_exit\":${direct_exit}},"

    p10_stop_gateway
    p10_stop_mock
    index=$((index + 1))
done

runs_json="[${runs_json%,}]"

python3 - "${WORKDIR}/params.json" <<PY
import json, sys
runs = json.loads('''${runs_json}''')
params = {
    "nofile_soft": ${NOFILE},
    "response_bytes": ${RESPONSE_BYTES},
    "body_size_note": "body_bytes is the request body; the response is a fixed fixture",
    "direct_baseline": ${SKIP_DIRECT} == 0,
    "runs": runs,
}
with open(sys.argv[1], "w", encoding="utf-8") as handle:
    json.dump(params, handle, indent=2)
PY

python3 "${P10_SELF_DIR}/report.py" \
    --harness nonstream \
    --workdir "${WORKDIR}" \
    --out "${OUT}"

p10_log "result file ${OUT}"
