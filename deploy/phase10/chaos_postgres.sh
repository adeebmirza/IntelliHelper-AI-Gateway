#!/usr/bin/env bash
# Phase 10 B — chaos: Postgres down.
#
#   deploy/phase10/chaos_postgres.sh
#   IH_PHASE10_SKIP_UNIT=1 deploy/phase10/chaos_postgres.sh
#
# Starts a throwaway Postgres on a free port, migrates it to the control
# plane's alembic head, boots ih-gateway against it, writes rows, kills
# Postgres with an immediate stop, keeps serving, brings Postgres back, and
# checks the Phase 10 contract: inference continues, usage spills metadata,
# the spill drains when Postgres returns, rollups catch up, and the spill
# from this run carries no prompt.
#
# The prompt is a unique string so "no prompt anywhere" is checkable.
#
# Env: IH_PHASE10_SKIP_UNIT=1 skips the ih-core spill unit test,
#      IH_PHASE10_REPORT_ONLY=1 prints evidence and exits 0.

source "$(dirname "$0")/common.sh"
trap phase10_cleanup EXIT

PROMPT="phase10-spill-probe-sk-abcdefghijklmnopqrstuvwx"
BEFORE=40
DURING=30
AFTER=5

build_bins
tmp=$(new_tmpdir)
make_master_key "${tmp}/master.key"
PY=$(python_crypto)
PLAIN=$(python_plain)

PG_PORT=$(pick_port)
start_postgres "${tmp}/pg" "${PG_PORT}" "${PG_DB}"
migrate_postgres "postgresql+psycopg://ih@127.0.0.1:${PG_PORT}/${PG_DB}"
echo "postgres on 127.0.0.1:${PG_PORT}/${PG_DB}"

start_mock "${tmp}/mock.log" --body-file "${FIXTURE}"
token=$("${PY}" "${PHASE10_DIR}/snapshot_tool.py" dev \
    --out "${tmp}/snapshot.json" --upstream "${MOCK_ADDR}")

start_gateway "${tmp}/gateway.log" \
    IH_MASTER_KEY_FILE="${tmp}/master.key" \
    IH_BIND=127.0.0.1:0 \
    IH_ADMIN_BIND=127.0.0.1:0 \
    IH_REPLICA_COUNT=1 \
    IH_SNAPSHOT_DEV=1 \
    IH_SNAPSHOT_PATH="${tmp}/snapshot.json" \
    IH_DATABASE_URL="postgresql://ih@127.0.0.1:${PG_PORT}/${PG_DB}" \
    IH_REQUEST_LOG_SAMPLE=1
echo "gateway public=${PUBLIC_ADDR} admin=${ADMIN_ADDR}"

# --- healthy --------------------------------------------------------------
"${PLAIN}" "${PHASE10_DIR}/probe.py" chat --target "${PUBLIC_ADDR}" --token "${token}" \
    --count "${BEFORE}" --prompt "${PROMPT}" > "${tmp}/before.json"
echo "healthy run: $(cat "${tmp}/before.json")"
assert_eq "${BEFORE}" "$(json_field "${tmp}/before.json" ok)" "every request answered 200 while Postgres was up"

rows_meta=0
for _ in $(seq 1 150); do
    rows_meta=$(psql_q "select count(*) from request_metadata" 2>/dev/null || echo 0)
    [[ "${rows_meta}" == "${BEFORE}" ]] && break
    sleep 0.2
done
rows_events=$(psql_q "select count(*) from usage_events" 2>/dev/null || echo 0)
rollup_requests=$(psql_q "select coalesce(sum(requests),0) from usage_rollups" 2>/dev/null || echo 0)
assert_eq "${BEFORE}" "${rows_meta}" "request_metadata rows landed"
assert_eq "${BEFORE}" "${rows_events}" "usage_events rows landed"
assert_eq "${BEFORE}" "${rollup_requests}" "usage_rollups caught up"

# --- Postgres down --------------------------------------------------------
stop_postgres
for _ in $(seq 1 50); do
    pg_ready && sleep 0.2 && continue
    break
done
echo "postgres stopped"

"${PLAIN}" "${PHASE10_DIR}/probe.py" chat --target "${PUBLIC_ADDR}" --token "${token}" \
    --count "${DURING}" --prompt "${PROMPT}" > "${tmp}/during.json"
echo "postgres-down run: $(cat "${tmp}/during.json")"
assert_eq "${DURING}" "$(json_field "${tmp}/during.json" ok)" "inference continues with Postgres down"

spill_usage=$(metric ih_usage_spill_total)
spill_meta=$(metric ih_request_metadata_spill_total)
assert_ge 1 "${spill_usage}" "usage spilled while Postgres was down"
assert_ge 1 "${spill_meta}" "request metadata spilled while Postgres was down"
assert_eq "0" "$(metric ih_usage_dropped_total)" "no usage row was dropped"
assert_eq "0" "$(metric ih_request_metadata_dropped_total)" "no metadata row was dropped"
assert_eq "0" "$(metric ih_body_dropped_total)" "no body was queued or dropped"

if grep -q "${PROMPT}" "${tmp}/gateway.log"; then
    bad "the gateway log carries the prompt"
else
    ok "the gateway log does not carry the prompt"
fi

# --- Postgres back --------------------------------------------------------
start_postgres_again
for _ in $(seq 1 100); do
    pg_ready && break
    sleep 0.2
done
echo "postgres back up"

# New traffic proves the database is usable again; the spilled rows must
# arrive on their own if the spill drains.
"${PLAIN}" "${PHASE10_DIR}/probe.py" chat --target "${PUBLIC_ADDR}" --token "${token}" \
    --count "${AFTER}" --prompt "${PROMPT}" > "${tmp}/after.json"
echo "postgres-back run: $(cat "${tmp}/after.json")"

rows_after=0
for _ in $(seq 1 100); do
    rows_after=$(psql_q "select count(*) from request_metadata" 2>/dev/null || echo 0)
    [[ "${rows_after}" == "$(( BEFORE + DURING + AFTER ))" ]] && break
    sleep 0.2
done
info "request_metadata rows after Postgres returned: ${rows_after} (expected $(( BEFORE + DURING + AFTER )))"
info "ih_usage_spill_total is still $(metric ih_usage_spill_total) (it is a cumulative counter)"

assert_eq "$(( BEFORE + DURING + AFTER ))" "${rows_after}" \
    "the spill drained into Postgres once it returned"

drain_code=$(curl -sS -o "${tmp}/drain.json" -w '%{http_code}' --max-time 60 \
    -X POST "http://${ADMIN_ADDR}/admin/drain" || echo "000")
sleep 3
rows_after_drain=$(psql_q "select count(*) from request_metadata" 2>/dev/null || echo 0)
info "POST /admin/drain -> ${drain_code} $(cat "${tmp}/drain.json" 2>/dev/null); rows now ${rows_after_drain}"
assert_eq "$(( BEFORE + DURING + AFTER ))" "${rows_after_drain}" \
    "an explicit drain replays the spill into Postgres"

rollups_after=$(psql_q "select coalesce(sum(requests),0) from usage_rollups" 2>/dev/null || echo 0)
assert_eq "$(( BEFORE + DURING + AFTER ))" "${rollups_after}" "the rollups caught up after the spill drained"

# --- no prompt in the spill ----------------------------------------------
if [[ -f "${tmp}/spill" ]] || ls "${tmp}"/*.spill >/dev/null 2>&1; then
    if grep -qa "${PROMPT}" "${tmp}"/*.spill 2>/dev/null; then
        bad "the spill file carries the prompt"
    else
        ok "the spill file does not carry the prompt"
    fi
else
    gap "there is no spill file to inspect: ih-gateway builds Pipeline::new(MemoryUsage::new(), master), so the sealed spill lives in process memory and is never written to disk or exposed by any endpoint"
fi

if [[ "${IH_PHASE10_SKIP_UNIT:-0}" != "1" ]]; then
    if (cd "${ROOT}" && cargo test --locked -p ih-core \
        a_paused_store_spills_metadata_without_the_prompt > "${tmp}/unit.txt" 2>&1); then
        ok "ih-core unit test: a paused store spills metadata without the prompt"
    else
        bad "ih-core spill unit test failed (see ${tmp}/unit.txt)"
        tail -n 20 "${tmp}/unit.txt" >&2
    fi
else
    info "ih-core spill unit test skipped (IH_PHASE10_SKIP_UNIT=1)"
fi

finish
