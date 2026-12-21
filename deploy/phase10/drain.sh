#!/usr/bin/env bash
# Phase 10 C — graceful drain.
#
#   deploy/phase10/drain.sh
#   IH_PHASE10_STREAM_SECONDS=60 deploy/phase10/drain.sh
#
# Holds one SSE stream open against a paced ih-mock, calls POST /admin/drain on
# the admin port, and checks the Rollout contract: stop accepting, wait up to
# 30 seconds for the inflight stream, flush the usage channel and the spill,
# then exit. The stream is deliberately longer than 30 seconds so a 30 second
# cap would be visible.
#
# Env: IH_PHASE10_STREAM_SECONDS (45), IH_PHASE10_REPORT_ONLY=1.

source "$(dirname "$0")/common.sh"
trap phase10_cleanup EXIT

STREAM_SECONDS=${IH_PHASE10_STREAM_SECONDS:-45}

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

echo "gateway public=${PUBLIC_ADDR} admin=${ADMIN_ADDR}; the stream lasts ~${STREAM_SECONDS}s"

# One inflight stream, held by a probe that reports first-byte immediately.
"${PLAIN}" "${PHASE10_DIR}/probe.py" stream \
    --target "${PUBLIC_ADDR}" --token "${token}" \
    --timeout $(( STREAM_SECONDS + 60 )) \
    --out "${tmp}/stream.json" > "${tmp}/stream.log" 2>&1 &
STREAM_PID=$!
PIDS+=("${STREAM_PID}")

first_byte=0
for _ in $(seq 1 200); do
    if grep -q "first-byte" "${tmp}/stream.log" 2>/dev/null; then
        first_byte=1
        break
    fi
    sleep 0.1
done
if (( first_byte == 0 )); then
    echo "the stream never produced a first byte" >&2
    cat "${tmp}/stream.log" >&2
    exit 1
fi
echo "stream is inflight; ih_inflight_requests=$(metric ih_inflight_requests)"

# Drain, timed. The probe only writes stream.json when the stream ends, so its
# absence right here means the stream was still open when drain returned.
drain_start=$(date +%s.%N)
drain_code=$(curl -sS -o "${tmp}/drain.json" -w '%{http_code}' --max-time 120 \
    -X POST "http://${ADMIN_ADDR}/admin/drain" || echo "000")
drain_end=$(date +%s.%N)
drain_seconds=$("${PLAIN}" -c "print(round(${drain_end} - ${drain_start}, 3))")
stream_open_at_drain=1
if [[ -f "${tmp}/stream.json" ]]; then stream_open_at_drain=0; fi
echo "POST /admin/drain -> ${drain_code} $(cat "${tmp}/drain.json" 2>/dev/null) in ${drain_seconds}s"

# New requests on the public port must be refused.
"${PLAIN}" "${PHASE10_DIR}/probe.py" connect \
    --target "${PUBLIC_ADDR}" --timeout 5 > "${tmp}/connect.json"
"${PLAIN}" "${PHASE10_DIR}/probe.py" chat \
    --target "${PUBLIC_ADDR}" --token "${token}" --count 1 --timeout 10 \
    > "${tmp}/chat_after.json"
echo "after drain: connect=$(cat "${tmp}/connect.json")"
echo "after drain: chat=$(cat "${tmp}/chat_after.json")"

wait "${STREAM_PID}" 2>/dev/null || true
stream_total=$(json_field "${tmp}/stream.json" total_s)
stream_completed=$(json_field "${tmp}/stream.json" completed)
stream_status=$(json_field "${tmp}/stream.json" status)
stream_bytes=$(json_field "${tmp}/stream.json" bytes)
stream_error=$(json_field "${tmp}/stream.json" error)

still_running=0
if kill -0 "${GATEWAY_PID}" 2>/dev/null; then still_running=1; fi

info "inflight stream: status=${stream_status} total=${stream_total}s completed=${stream_completed} bytes=${stream_bytes} error='${stream_error}'"
info "drain returned after ${drain_seconds}s with the stream still open: ${stream_open_at_drain}"
info "gateway still running after the drain: ${still_running}"

# --- contract -------------------------------------------------------------
assert_eq "200" "${drain_code}" "POST /admin/drain answers 200"
assert_eq "drained" "$(json_field "${tmp}/drain.json" status)" \
    "the usage channel and the spill were flushed"

connect_result=$(json_field "${tmp}/connect.json" result)
if [[ "${connect_result}" == "refused" ]]; then
    ok "a new public connection is refused after the drain"
else
    bad "the public port still accepts after the drain (${connect_result})"
    gap "crates/ih-gateway/src/server.rs has no drain state: the accept loop never stops and never closes the listener"
fi

chat_ok=$(json_field "${tmp}/chat_after.json" ok)
chat_errors=$(json_field "${tmp}/chat_after.json" transport_errors)
if [[ "${chat_ok}" == "0" && "${chat_errors}" == "1" ]]; then
    ok "a new public request cannot connect after the drain"
elif [[ "${chat_ok}" == "0" ]]; then
    ok "a new public request is refused after the drain"
else
    bad "a new public request is still served after the drain (${chat_ok} of 1 answered 200)"
fi

if (( stream_open_at_drain == 1 )); then
    waited_cap=$("${PLAIN}" -c "print(int(${drain_seconds} >= 30))")
    if (( waited_cap == 1 )); then
        ok "the drain waited the 30 second cap for the inflight stream"
    else
        bad "the drain returned in ${drain_seconds}s while an inflight stream was still open"
        gap "UsageHub::drain only flushes the usage pipeline; it never waits for inflight requests and applies no 30 second cap"
    fi
else
    ok "the drain waited for the inflight stream to finish"
fi

if [[ "${stream_completed}" == "True" ]]; then
    ok "the inflight stream was not cut mid-flight (${stream_bytes} bytes, status ${stream_status})"
else
    bad "the inflight stream did not complete cleanly (${stream_completed}, error '${stream_error}')"
fi

stream_total_num=${stream_total%%.*}
if [[ -n "${stream_total_num}" ]] && (( stream_total_num > 30 )); then
    info "the stream ran ${stream_total}s, past the 30 second cap, so no cap is applied to it today"
fi

assert_eq "0" "$(metric ih_usage_dropped_total)" "no usage row was dropped by the flush"
assert_eq "0" "$(metric ih_request_metadata_dropped_total)" "no metadata row was dropped by the flush"

if (( still_running == 0 )); then
    ok "the process exited after the flush"
else
    bad "the process is still running after a completed drain"
    gap "POST /admin/drain returns a status but never terminates the process, so a deploy cannot rely on it"
fi

finish
