#!/usr/bin/env bash
# Phase 10 harness 4: idle RSS of the release data-plane process.
#
# Usage:
#   deploy/phase10/idle_rss.sh [--out /path/to/result.json]
#   PHASE10_OUT=/path/to/result.json deploy/phase10/idle_rss.sh
#
# Boots the release ih-gateway with no snapshot at all (no IH_SNAPSHOT_PATH and
# no IH_BENCH_OPEN), waits PHASE10_IDLE_SECONDS (default 60), and reports RSS.
# The target is under 40 MiB. With no snapshot the process still runs its
# snapshot-pull thread, its lease reconciliation thread, and the usage task, so
# this is the true floor of the data plane, not a stripped binary.
#
# /readyz is 503 for the whole run: that is the expected state, not a failure.
#
# Environment:
#   PHASE10_OUT             result file (default ./phase10-idle-rss.json)
#   PHASE10_IDLE_SECONDS    wait after boot                 (60)
#   PHASE10_SAMPLE_SECONDS  RSS sample interval             (5)
#   PHASE10_LAB_HOST=1      declare the Phase 10 lab gate host
#   PHASE10_SKIP_BUILD=1    use the binaries already in target/release
#   PHASE10_KEEP_WORKDIR=1  keep logs and raw samples
#
# Nothing here binds a fixed port. Every listener is 127.0.0.1:0 and the
# address is read back out of the process log, so a developer's dev stack on
# 5432/5433/6379/8000/8080 is never touched.

set -euo pipefail

P10_SELF_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=deploy/phase10/lib.sh
source "${P10_SELF_DIR}/lib.sh"

OUT="${PHASE10_OUT:-./phase10-idle-rss.json}"
while [[ $# -gt 0 ]]; do
    case "$1" in
        --out)
            OUT=${2:?--out needs a path}
            shift 2
            ;;
        -h | --help)
            sed -n '2,40p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
            exit 0
            ;;
        *)
            p10_die "unknown argument $1"
            ;;
    esac
done

IDLE_SECONDS=${PHASE10_IDLE_SECONDS:-60}
SAMPLE_SECONDS=${PHASE10_SAMPLE_SECONDS:-5}

p10_workdir >/dev/null
WORKDIR=${P10_WORKDIR}
p10_trap
NOFILE=$(p10_raise_nofile)
EVENTS="${WORKDIR}/events.env"
: > "${EVENTS}"
p10_log "work directory ${WORKDIR}"

p10_build
GATEWAY=$(p10_bin ih-gateway)

BOOT_MS=$(p10_now_ms)
p10_start_gateway "${WORKDIR}/gw.log" "-"
p10_log "gateway public ${P10_GW_PUBLIC} admin ${P10_GW_ADMIN}"

READY_STATUS=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 \
    "http://${P10_GW_ADMIN}/readyz" || echo "000")
p10_kv "${EVENTS}" "readyz_status=${READY_STATUS}"
p10_kv "${EVENTS}" "binary=${GATEWAY}"
p10_kv "${EVENTS}" "binary_bytes=$(wc -c < "${GATEWAY}" | tr -d ' ')"
p10_kv "${EVENTS}" "control_snapshot_url=http://127.0.0.1:8001/internal/snapshot (loopback, never dialed)"

START_MS=$(p10_now_ms)
printf 't_ms,value\n' > "${WORKDIR}/rss.csv"
while (( $(p10_now_ms) - START_MS < IDLE_SECONDS * 1000 )); do
    now=$(( $(p10_now_ms) - START_MS ))
    rss=$(p10_rss_kib "${P10_GW_PID}" 2>/dev/null || true)
    if [[ -n "${rss}" ]]; then
        printf '%s,%s\n' "${now}" "${rss}" >> "${WORKDIR}/rss.csv"
    fi
    sleep "${SAMPLE_SECONDS}"
done

# One last sample exactly at the deadline.
now=$(( $(p10_now_ms) - START_MS ))
rss=$(p10_rss_kib "${P10_GW_PID}" 2>/dev/null || true)
if [[ -n "${rss}" ]]; then
    printf '%s,%s\n' "${now}" "${rss}" >> "${WORKDIR}/rss.csv"
fi

p10_kv "${EVENTS}" "fd_count=$(p10_fd_count "${P10_GW_PID}" 2>/dev/null || echo 0)"
p10_kv "${EVENTS}" "boot_to_first_sample_ms=$(( START_MS - BOOT_MS ))"
p10_log "idle RSS after ${IDLE_SECONDS}s: ${rss:-unknown} KiB"

python3 - "${WORKDIR}/params.json" <<PY
import json, sys
params = {
    "nofile_soft": ${NOFILE},
    "seconds": ${IDLE_SECONDS},
    "sample_seconds": ${SAMPLE_SECONDS},
    "rss_budget_mib": 40,
    "snapshot": "none",
}
with open(sys.argv[1], "w", encoding="utf-8") as handle:
    json.dump(params, handle, indent=2)
PY

python3 "${P10_SELF_DIR}/report.py" \
    --harness idle_rss \
    --workdir "${WORKDIR}" \
    --out "${OUT}"

p10_log "result file ${OUT}"
