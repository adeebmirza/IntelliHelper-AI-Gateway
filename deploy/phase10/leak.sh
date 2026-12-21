#!/usr/bin/env bash
# Phase 10 E — leak check under the stream workload.
#
#   deploy/phase10/leak.sh
#   IH_PHASE10_STREAMS=200 IH_PHASE10_STREAM_SECONDS=20 deploy/phase10/leak.sh
#
# Runs the stream workload against a paced ih-mock, samples RSS and the
# gateway's file-descriptor count once a second, and then checks the two
# Phase 10 leak assertions: the mock reports zero live upstreams within
# 2 seconds of the last client disconnect, and the gateway's FD count is back
# at the pre-test baseline within 10 seconds.
#
# Env: IH_PHASE10_STREAMS (200), IH_PHASE10_STREAM_SECONDS (20),
#      IH_PHASE10_REPORT_ONLY=1.

source "$(dirname "$0")/common.sh"
trap phase10_cleanup EXIT

STREAMS=${IH_PHASE10_STREAMS:-200}
STREAM_SECONDS=${IH_PHASE10_STREAM_SECONDS:-20}
LOAD_SECONDS=$(( STREAM_SECONDS + 15 ))

build_bins
tmp=$(new_tmpdir)
make_master_key "${tmp}/master.key"
PY=$(python_crypto)
PLAIN=$(python_plain)

start_mock "${tmp}/mock.log" \
    --pace-ms 1000 --pace-chunks "${STREAM_SECONDS}" \
    --stats-bind 127.0.0.1:0 --no-record

token=$("${PY}" "${PHASE10_DIR}/snapshot_tool.py" dev \
    --out "${tmp}/snapshot.json" --upstream "${MOCK_ADDR}")

start_gateway "${tmp}/gateway.log" \
    IH_MASTER_KEY_FILE="${tmp}/master.key" \
    IH_BIND=127.0.0.1:0 \
    IH_ADMIN_BIND=127.0.0.1:0 \
    IH_REPLICA_COUNT=1 \
    IH_SNAPSHOT_DEV=1 \
    IH_SNAPSHOT_PATH="${tmp}/snapshot.json" \
    IH_REQUEST_LOG_SAMPLE=1

echo "gateway public=${PUBLIC_ADDR} admin=${ADMIN_ADDR}"
echo "workload: ${STREAMS} concurrent streams, each ~${STREAM_SECONDS}s"

fd_baseline=$(fd_count "${GATEWAY_PID}")
rss_baseline=$(rss_kib "${GATEWAY_PID}")
info "pre-test baseline: fd=${fd_baseline} rss=${rss_baseline} KiB"

: > "${tmp}/samples.txt"
(
    while true; do
        printf '%s %s %s\n' "$(date +%s)" "$(rss_kib "${GATEWAY_PID}")" "$(fd_count "${GATEWAY_PID}")" \
            >> "${tmp}/samples.txt"
        sleep 1
    done
) &
SAMPLER=$!
PIDS+=("${SAMPLER}")

set +e
"${BIN_DIR}/ih-load" --mode stream \
    --target "${PUBLIC_ADDR}" \
    --concurrency "${STREAMS}" \
    --seconds "${LOAD_SECONDS}" \
    --api-key "${token}" > "${tmp}/load.txt" 2> "${tmp}/load.err"
LOAD_EXIT=$?
set -e
cat "${tmp}/load.txt"
[[ -s "${tmp}/load.err" ]] && cat "${tmp}/load.err" >&2

disconnect_at=$(date +%s)

# The mock must see zero live upstreams within 2 seconds.
mock_zero=0
mock_wait=""
for step in $(seq 1 20); do
    active=$(mock_active)
    if [[ "${active}" == "active 0" ]]; then
        mock_zero=1
        mock_wait=$("${PLAIN}" -c "print(round($(date +%s) - ${disconnect_at} + ${step} * 0.1, 2))")
        break
    fi
    sleep 0.1
done

# The gateway FD count must be back at the baseline within 10 seconds.
fd_at_10=""
for _ in $(seq 1 12); do
    now=$(( $(date +%s) - disconnect_at ))
    if (( now >= 10 )); then
        fd_at_10=$(fd_count "${GATEWAY_PID}")
        break
    fi
    sleep 1
done
[[ -n "${fd_at_10}" ]] || fd_at_10=$(fd_count "${GATEWAY_PID}")

kill "${SAMPLER}" 2>/dev/null || true

read -r slope growth peak_fd <<< "$("${PLAIN}" - "${tmp}/samples.txt" <<'PY'
import sys

rows = []
with open(sys.argv[1], encoding="utf-8") as handle:
    for line in handle:
        parts = line.split()
        if len(parts) != 3:
            continue
        rows.append((int(parts[0]), int(parts[1]), int(parts[2])))
if len(rows) < 3:
    print("0 0 0")
    raise SystemExit(0)
t0 = rows[0][0]
xs = [row[0] - t0 for row in rows]
ys = [row[1] for row in rows]
n = len(xs)
mean_x = sum(xs) / n
mean_y = sum(ys) / n
denominator = sum((x - mean_x) ** 2 for x in xs)
slope = 0.0
if denominator:
    slope = sum((x - mean_x) * (y - mean_y) for x, y in zip(xs, ys)) / denominator
print(f"{slope:.2f} {ys[-1] - ys[0]} {max(row[2] for row in rows)}")
PY
)"

rss_end=$(rss_kib "${GATEWAY_PID}")
info "ih-load exit=${LOAD_EXIT} $(cat "${tmp}/load.txt" | tr '\n' ' ')"
info "rss: baseline=${rss_baseline} KiB, peak-to-end growth=${growth} KiB, slope=${slope} KiB/s, end=${rss_end} KiB"
info "fd: baseline=${fd_baseline}, peak=${peak_fd}, at +10s=${fd_at_10}"
info "mock reported 'active 0' within 2s: ${mock_zero} (${mock_wait:-not reached})"

assert_eq "0" "$(sed -n 's/.*errors=\([0-9]*\).*/\1/p' "${tmp}/load.txt" | head -n 1)" \
    "no stream failed"

if (( mock_zero == 1 )); then
    ok "the mock reports zero live upstreams within 2 seconds of the last disconnect"
else
    bad "the mock still reports live upstreams 2 seconds after the last disconnect"
fi

assert_le "${fd_baseline}" "${fd_at_10}" \
    "the gateway FD count is back at the pre-test baseline within 10 seconds"

finish
