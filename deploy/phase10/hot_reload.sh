#!/usr/bin/env bash
# Phase 10 D — hot reload under load.
#
#   deploy/phase10/hot_reload.sh
#   IH_PHASE10_SECONDS=60 IH_PHASE10_RPS=200 deploy/phase10/hot_reload.sh
#
# Boots ih-mock and ih-gateway on a dev snapshot, points the data plane's
# snapshot pull (IH_CONTROL_SNAPSHOT_URL) at a stub control plane that
# republishes a sealed revision every 5 seconds, and drives ih-load through
# the whole window. Passes when no request fails, the gateway records no 5xx,
# and the published revisions actually land while the load is running.
#
# The stub stands in for ih-control's private GET /internal/snapshot. The
# gateway refuses to pull from 127.0.0.1/localhost/::1, so the stub binds the
# primary non-loopback address (or 127.0.0.2 where that is bindable).
#
# Env: IH_PHASE10_SECONDS (30), IH_PHASE10_RPS (200),
#      IH_PHASE10_CONCURRENCY (32), IH_PHASE10_PUBLISH_INTERVAL (5),
#      IH_PHASE10_REPORT_ONLY=1 to print evidence and exit 0.

source "$(dirname "$0")/common.sh"
trap phase10_cleanup EXIT

RUN_SECONDS=${IH_PHASE10_SECONDS:-30}
RPS=${IH_PHASE10_RPS:-200}
CONCURRENCY=${IH_PHASE10_CONCURRENCY:-32}
INTERVAL=${IH_PHASE10_PUBLISH_INTERVAL:-5}
PUBLISHES=$(( RUN_SECONDS / INTERVAL ))

build_bins
tmp=$(new_tmpdir)
make_master_key "${tmp}/master.key"
PY=$(python_crypto)

start_mock "${tmp}/mock.log" --body-file "${FIXTURE}"

token=$("${PY}" "${PHASE10_DIR}/snapshot_tool.py" dev \
    --out "${tmp}/snapshot.json" --upstream "${MOCK_ADDR}")

HOST=$(pull_host) || { echo "no non-loopback address for the snapshot stub" >&2; exit 1; }
PUB_PORT=$(pick_port)
"${PY}" "${PHASE10_DIR}/snapshot_tool.py" publish \
    --bind "${HOST}:${PUB_PORT}" \
    --master "${tmp}/master.key" \
    --snapshot "${tmp}/snapshot.json" \
    --first-revision 2 \
    --interval "${INTERVAL}" \
    --count "${PUBLISHES}" \
    --token phase10-internal \
    --state "${tmp}/revision" \
    > "${tmp}/publisher.log" 2>&1 &
PUB_PID=$!
PIDS+=("${PUB_PID}")
for _ in $(seq 1 100); do
    if grep -q "listening on" "${tmp}/publisher.log" 2>/dev/null; then break; fi
    if ! kill -0 "${PUB_PID}" 2>/dev/null; then
        cat "${tmp}/publisher.log" >&2
        exit 1
    fi
    sleep 0.1
done
grep -q "listening on" "${tmp}/publisher.log" || { echo "stub never listened" >&2; exit 1; }

start_gateway "${tmp}/gateway.log" \
    IH_MASTER_KEY_FILE="${tmp}/master.key" \
    IH_BIND=127.0.0.1:0 \
    IH_ADMIN_BIND=127.0.0.1:0 \
    IH_REPLICA_COUNT=1 \
    IH_SNAPSHOT_DEV=1 \
    IH_SNAPSHOT_PATH="${tmp}/snapshot.json" \
    IH_CONTROL_SNAPSHOT_URL="http://${HOST}:${PUB_PORT}/internal/snapshot" \
    IH_INTERNAL_TOKEN=phase10-internal \
    IH_SNAPSHOT_LKG="${tmp}/lkg.bin" \
    IH_REQUEST_LOG_SAMPLE=1

echo "gateway public=${PUBLIC_ADDR} admin=${ADMIN_ADDR} stub=${HOST}:${PUB_PORT}"
echo "load: ${RPS} rps for ${RUN_SECONDS}s, a publish every ${INTERVAL}s (${PUBLISHES} republishes)"

revision_at_start=$(metric ih_snapshot_revision)
: > "${tmp}/revisions.txt"
(
    while true; do
        metric ih_snapshot_revision >> "${tmp}/revisions.txt" 2>/dev/null || true
        sleep 1
    done
) &
SAMPLER=$!
PIDS+=("${SAMPLER}")

set +e
"${BIN_DIR}/ih-load" \
    --target "${PUBLIC_ADDR}" \
    --metrics "${ADMIN_ADDR}" \
    --rps "${RPS}" \
    --seconds "${RUN_SECONDS}" \
    --concurrency "${CONCURRENCY}" \
    --body-bytes 1024 \
    --api-key "${token}" > "${tmp}/load.txt" 2> "${tmp}/load.err"
LOAD_EXIT=$?
set -e

kill "${SAMPLER}" 2>/dev/null || true
sleep 4   # the pull loop is on a 2 second period

cat "${tmp}/load.txt"
[[ -s "${tmp}/load.err" ]] && cat "${tmp}/load.err" >&2

revision_at_end=$(metric ih_snapshot_revision)
published=$(cat "${tmp}/revision" 2>/dev/null || echo 0)
observed_revisions=$(sort -u "${tmp}/revisions.txt" | grep -c '^[0-9]' || true)

server_errors=$(sed -n 's/.*server_errors=\([0-9]*\).*/\1/p' "${tmp}/load.txt" | head -n 1)
transport_errors=$(sed -n 's/.*transport_errors=\([0-9]*\).*/\1/p' "${tmp}/load.txt" | head -n 1)
client_errors=$(sed -n 's/.*client_errors=\([0-9]*\).*/\1/p' "${tmp}/load.txt" | head -n 1)
requests=$(sed -n 's/.*requests=\([0-9]*\).*/\1/p' "${tmp}/load.txt" | head -n 1)
p99=$(sed -n 's/.*p99_le=\([0-9.a-z]*\).*/\1/p' "${tmp}/load.txt" | head -n 1)

info "ih-load exit=${LOAD_EXIT} requests=${requests:-0} p99_le=${p99:-none}"
info "revision at load start=${revision_at_start}, at end=${revision_at_end}, published=${published}"
info "distinct revisions observed during the load window=${observed_revisions}"

assert_eq "0" "${server_errors:-missing}" "no 5xx from the client side during reloads"
assert_eq "0" "${transport_errors:-missing}" "no transport error during reloads"
assert_eq "0" "${client_errors:-missing}" "no 4xx during reloads"
assert_eq "0" "$(gateway_5xx)" "the gateway recorded no 5xx"
assert_eq "0" "$(metric ih_snapshot_rejected_total)" "no snapshot was rejected"
assert_eq "0" "$(metric ih_usage_dropped_total)" "no usage row was dropped"

if (( observed_revisions > 1 )); then
    ok "reloads happened inside the load window (${observed_revisions} distinct revisions)"
else
    bad "no reload landed inside the load window (${observed_revisions} distinct revisions)"
fi
assert_ge 2 "${revision_at_end}" "the gateway advanced past its boot revision"
assert_ge "${published}" "${revision_at_end}" "the gateway is not ahead of the publisher"

if [[ -f "${tmp}/lkg.bin" ]]; then
    mode=$(stat -f '%Lp' "${tmp}/lkg.bin" 2>/dev/null || stat -c '%a' "${tmp}/lkg.bin")
    assert_eq "600" "${mode}" "the last-known-good file was rewritten at mode 0600"
else
    bad "no last-known-good file was written (IH_SNAPSHOT_LKG)"
fi

finish
