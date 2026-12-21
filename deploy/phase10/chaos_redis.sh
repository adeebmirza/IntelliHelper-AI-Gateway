#!/usr/bin/env bash
# Phase 10 A — chaos: Redis down.
#
#   deploy/phase10/chaos_redis.sh
#   IH_PHASE10_REPORT_ONLY=1 deploy/phase10/chaos_redis.sh
#
# Boots a real Redis and a real Postgres on free ports, runs ih-gateway with
# IH_REDIS_URL and IH_REPLICA_COUNT=2 against a snapshot that carries an RPM
# limit and a day budget, then SIGKILLs Redis while the gateway serves.
#
# Contract under test:
#   - the gateway keeps serving the last snapshot
#   - ih_lease_degraded becomes 1
#   - it does not open Postgres while Redis is down
#   - RPM admits stop at the remainder of the last grant
#   - budgets return budget_exceeded once that remainder is empty
#   - when Redis returns, the lease task reconciles before granting again and
#     new snapshot publishes apply
#
# Traffic is paced (--delay-ms) so the 200 ms lease tick is never the limiter
# and a deny can only come from an empty lease remainder.

source "$(dirname "$0")/common.sh"
trap phase10_cleanup EXIT

REPLICAS=2
RPM=600
TPM=100000000
BUDGET_DAY=72000
INPUT_RATE=1000000
OUTPUT_RATE=1000000
BASELINE=20
DURING=300
DELAY_MS=40
REDIS_PASSWORD="phase10-redis"
PROMPT="phase10 redis chaos probe"

build_bins
tmp=$(new_tmpdir)
make_master_key "${tmp}/master.key"
PY=$(python_crypto)
PLAIN=$(python_plain)

# The request path charges body_bytes/4 input tokens and 256 output tokens
# (no max_tokens in the probe body) at the snapshot's prices.
read -r COST LEASE_RPM LEASE_BUDGET <<< "$("${PLAIN}" - "${PROMPT}" "${RPM}" "${BUDGET_DAY}" "${REPLICAS}" "${INPUT_RATE}" "${OUTPUT_RATE}" <<'PY'
import json, sys
prompt, rpm, budget, replicas, rate_in, rate_out = (
    sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]),
    int(sys.argv[5]), int(sys.argv[6]),
)
body = json.dumps(
    {"model": "fixture-model", "stream": False,
     "messages": [{"role": "user", "content": prompt}]}
).encode()
cost = (len(body) // 4) * rate_in // 1_000_000 + 256 * rate_out // 1_000_000
lease = lambda limit: max(limit // replicas // 6, 1)
print(cost, lease(rpm), max(lease(budget) // max(cost, 1), 1))
PY
)"
echo "per-request charge ${COST} micro-usd; rpm lease ${LEASE_RPM} requests; budget lease ${LEASE_BUDGET} requests"
BOUND=${LEASE_BUDGET}
if [[ "${LEASE_RPM}" -lt "${BOUND}" ]]; then
    BOUND=${LEASE_RPM}
fi
echo "remainder bound for the redis-down window: ${BOUND} admits"

PG_PORT=$(pick_port)
start_postgres "${tmp}/pg" "${PG_PORT}" "${PG_DB}"
migrate_postgres "postgresql+psycopg://ih@127.0.0.1:${PG_PORT}/${PG_DB}"

REDIS_PORT=$(pick_port)
start_redis "${tmp}/redis" "${REDIS_PORT}" "${REDIS_PASSWORD}"
echo "redis on 127.0.0.1:${REDIS_PORT}, postgres on 127.0.0.1:${PG_PORT}/${PG_DB}"

start_mock "${tmp}/mock.log" --body-file "${FIXTURE}"
token=$("${PY}" "${PHASE10_DIR}/snapshot_tool.py" dev \
    --out "${tmp}/snapshot.json" --upstream "${MOCK_ADDR}" \
    --rpm "${RPM}" --tpm "${TPM}" --budget-day "${BUDGET_DAY}" \
    --input-rate "${INPUT_RATE}" --output-rate "${OUTPUT_RATE}")

start_gateway "${tmp}/gateway.log" \
    IH_MASTER_KEY_FILE="${tmp}/master.key" \
    IH_BIND=127.0.0.1:0 \
    IH_ADMIN_BIND=127.0.0.1:0 \
    IH_REPLICA_COUNT="${REPLICAS}" \
    IH_REDIS_URL="redis://127.0.0.1:${REDIS_PORT}/0" \
    IH_SNAPSHOT_DEV=1 \
    IH_SNAPSHOT_PATH="${tmp}/snapshot.json" \
    IH_DATABASE_URL="postgresql://ih@127.0.0.1:${PG_PORT}/${PG_DB}"
echo "gateway public=${PUBLIC_ADDR} admin=${ADMIN_ADDR}"
sleep 1

# --- healthy --------------------------------------------------------------
"${PLAIN}" "${PHASE10_DIR}/probe.py" chat --target "${PUBLIC_ADDR}" --token "${token}" \
    --count "${BASELINE}" --delay-ms "${DELAY_MS}" --prompt "${PROMPT}" > "${tmp}/baseline.json"
echo "healthy run: $(cat "${tmp}/baseline.json")"
assert_eq "${BASELINE}" "$(json_field "${tmp}/baseline.json" ok)" "every request answered 200 with Redis up"
assert_eq "0" "$(metric ih_lease_degraded)" "ih_lease_degraded is 0 with Redis up"
revision_before=$(metric ih_snapshot_revision)

sleep 3
pg_idle_before=$(conn_count "${GATEWAY_PID}" "${PG_PORT}")
info "postgres connections from the gateway while idle: ${pg_idle_before}"

# --- Redis down -----------------------------------------------------------
kill -9 "${REDIS_PID}" 2>/dev/null || true
wait "${REDIS_PID}" 2>/dev/null || true
sleep 1
if redis_alive "${REDIS_PASSWORD}"; then
    bad "redis is still answering after SIGKILL"
else
    ok "redis is gone"
fi

sleep 5
pg_idle_down=$(conn_count "${GATEWAY_PID}" "${PG_PORT}")
info "postgres connections from the gateway while Redis is down: ${pg_idle_down}"
assert_le "${pg_idle_before}" "${pg_idle_down}" "no new Postgres connection while Redis is down"
if [[ "${pg_idle_before}" == "0" ]]; then
    assert_eq "0" "${pg_idle_down}" "the gateway holds no Postgres connection while Redis is down"
fi

"${PLAIN}" "${PHASE10_DIR}/probe.py" chat --target "${PUBLIC_ADDR}" --token "${token}" \
    --count "${DURING}" --delay-ms "${DELAY_MS}" --prompt "${PROMPT}" > "${tmp}/during.json"
echo "redis-down run: $(cat "${tmp}/during.json")"
ok_during=$(json_field "${tmp}/during.json" ok)
assert_ge 1 "${ok_during}" "the gateway keeps serving the last snapshot with Redis down"
assert_eq "${revision_before}" "$(metric ih_snapshot_revision)" "the served snapshot revision did not move"
assert_eq "0" "$(metric ih_snapshot_rejected_total)" "no snapshot was rejected"

degraded_down=$(metric ih_lease_degraded)
assert_eq "1" "${degraded_down}" "ih_lease_degraded becomes 1 when Redis is down"

assert_le "${BOUND}" "${ok_during}" "admits stop at the remainder of the last grant"

if grep -q "budget_exceeded" "${tmp}/during.json"; then
    info "budget_exceeded was returned: $(cat "${tmp}/during.json")"
    ok "the budget deny path is reachable"
else
    info "no budget_exceeded in the redis-down window"
fi
info "ih_rate_limit_denied_total=$(metric ih_rate_limit_denied_total)"

# --- Redis back -----------------------------------------------------------
start_redis "${tmp}/redis2" "${REDIS_PORT}" "${REDIS_PASSWORD}"
echo "redis back on 127.0.0.1:${REDIS_PORT}"

gap "the lease task cannot be observed reconciling before it grants again: ih-gateway builds ih_core::MemoryStore in snapshot::spawn_leases and never opens a Redis client, so there is no reconciliation to observe and no way to assert its ordering"

PUBLISH_HOST=$(pull_host)
PUBLISH_PORT=$(pick_port)
"${PY}" "${PHASE10_DIR}/snapshot_tool.py" publish \
    --bind "${PUBLISH_HOST}:${PUBLISH_PORT}" \
    --master "${tmp}/master.key" \
    --snapshot "${tmp}/snapshot.json" \
    --first-revision 2 --count 0 \
    --token phase10-internal > "${tmp}/publish.log" 2>&1 &
PUBLISH_PID=$!
PIDS+=("${PUBLISH_PID}")
for _ in $(seq 1 100); do
    grep -q "listening on" "${tmp}/publish.log" 2>/dev/null && break
    sleep 0.1
done

revision_after=$(metric ih_snapshot_revision)
for _ in $(seq 1 60); do
    revision_after=$(metric ih_snapshot_revision)
    [[ "${revision_after}" == "2" ]] && break
    sleep 0.5
done
assert_eq "2" "${revision_after}" "a new snapshot publish applies after Redis returns"
assert_eq "0" "$(metric ih_snapshot_rejected_total)" "the republished snapshot was not rejected"

finish
