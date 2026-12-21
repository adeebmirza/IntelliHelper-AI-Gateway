#!/usr/bin/env bash
# Shared helpers for the Phase 10 harnesses in this directory. Source it, do
# not run it:
#
#     source "$(dirname "$0")/common.sh"
#
# Every port is picked at run time and the operator's dev stack is refused
# (5432/5433/6379/8000/8080/8081/19090/19091 are never handed out). Nothing
# here commits, pushes, or edits a file outside deploy/phase10.
#
# Exit status of a harness: 0 when every contract assertion holds, 1 when any
# assertion fails or a required capability is missing. Set
# IH_PHASE10_REPORT_ONLY=1 to print the same evidence and exit 0.

set -euo pipefail

PHASE10_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "${PHASE10_DIR}/../.." && pwd)
BIN_DIR="${ROOT}/target/release"
FIXTURE="${ROOT}/contracts/fixtures/openai/chat_non_stream.json"

PIDS=()
DIRS=()
USED_PORTS=""
FORBIDDEN_PORTS="5432 5433 6379 8000 8001 8080 8081 19090 19091"
RESULTS=()

MOCK_PID=""; MOCK_ADDR=""; MOCK_STATS=""
GATEWAY_PID=""; PUBLIC_ADDR=""; ADMIN_ADDR=""
REDIS_PID=""; REDIS_PORT=""
PG_DIR=""; PG_PORT=""; PG_DB="ih_phase10"

# ---------------------------------------------------------------- assertions

record() { # record <PASS|FAIL|GAP|INFO> <text>
    RESULTS+=("$1|$2")
    printf '%-5s %s\n' "$1" "$2"
}

ok()   { record PASS "$1"; }
bad()  { record FAIL "$1"; }
gap()  { record GAP  "$1"; }
info() { record INFO "$1"; }

# assert_eq <expected> <actual> <text>
assert_eq() {
    if [[ "$1" == "$2" ]]; then
        ok "$3 ($2)"
    else
        bad "$3 (expected $1, observed $2)"
    fi
}

# assert_le <limit> <actual> <text>
assert_le() {
    if [[ "$2" -le "$1" ]]; then
        ok "$3 ($2 <= $1)"
    else
        bad "$3 (limit $1, observed $2)"
    fi
}

# assert_ge <floor> <actual> <text>
assert_ge() {
    if [[ "$2" -ge "$1" ]]; then
        ok "$3 ($2 >= $1)"
    else
        bad "$3 (floor $1, observed $2)"
    fi
}

finish() {
    local pass=0 fail=0 gaps=0 line status text
    echo
    echo "---- summary ----"
    for line in ${RESULTS[@]+"${RESULTS[@]}"}; do
        status=${line%%|*}
        text=${line#*|}
        echo "$status  $text"
        case "${status}" in
            PASS) pass=$((pass + 1)) ;;
            FAIL) fail=$((fail + 1)) ;;
            GAP)  gaps=$((gaps + 1)) ;;
        esac
    done
    echo "pass=${pass} fail=${fail} gap=${gaps}"
    if [[ "${IH_PHASE10_REPORT_ONLY:-0}" == "1" ]]; then
        echo "report-only mode: exiting 0"
        exit 0
    fi
    if (( fail + gaps > 0 )); then
        exit 1
    fi
    exit 0
}

# ------------------------------------------------------------------- process

register_dir() { DIRS+=("$1"); }

phase10_cleanup() {
    local pid dir
    if [[ -n "${PG_DIR}" && -d "${PG_DIR}/data" ]]; then
        pg_ctl -D "${PG_DIR}/data" -m immediate stop >/dev/null 2>&1 || true
    fi
    for pid in ${PIDS[@]+"${PIDS[@]}"}; do
        [[ -n "${pid}" ]] || continue
        kill "${pid}" 2>/dev/null || true
    done
    for pid in ${PIDS[@]+"${PIDS[@]}"}; do
        [[ -n "${pid}" ]] || continue
        wait "${pid}" 2>/dev/null || true
    done
    for dir in ${DIRS[@]+"${DIRS[@]}"}; do
        [[ -n "${dir}" ]] || continue
        if [[ -d "${dir}/pg/data" ]]; then
            pg_ctl -D "${dir}/pg/data" -m immediate stop >/dev/null 2>&1 || true
        fi
        rm -rf "${dir}"
    done
}

new_tmpdir() {
    local dir
    dir=$(mktemp -d "${TMPDIR:-/tmp}/ih-phase10-XXXXXX")
    register_dir "${dir}"
    echo "${dir}"
}

# -------------------------------------------------------------------- python

python_plain() { command -v python3 || command -v python; }

# The venv that already carries cryptography and the control plane.
python_crypto() {
    local candidate
    for candidate in \
        "${ROOT}/services/control/.venv/bin/python" \
        "$(python_plain)"; do
        [[ -n "${candidate}" ]] || continue
        if "${candidate}" -c "import cryptography" >/dev/null 2>&1; then
            echo "${candidate}"
            return 0
        fi
    done
    echo "no python with cryptography; install it or create services/control/.venv" >&2
    return 1
}

python_control() {
    local candidate
    for candidate in \
        "${ROOT}/services/control/.venv/bin/python" \
        "$(python_plain)"; do
        [[ -n "${candidate}" ]] || continue
        if "${candidate}" -c "import ih_control, alembic, psycopg" >/dev/null 2>&1; then
            echo "${candidate}"
            return 0
        fi
    done
    echo "no python with ih_control + alembic + psycopg (services/control/.venv)" >&2
    return 1
}

# --------------------------------------------------------------------- ports

port_free() {
    "$(python_plain)" - "$1" <<'PY'
import socket, sys
sock = socket.socket()
sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
try:
    sock.bind(("127.0.0.1", int(sys.argv[1])))
except OSError:
    raise SystemExit(1)
finally:
    sock.close()
PY
}

pick_port() {
    local port
    for _ in $(seq 1 60); do
        port=$("$(python_plain)" - <<'PY'
import socket
sock = socket.socket()
sock.bind(("127.0.0.1", 0))
print(sock.getsockname()[1])
sock.close()
PY
)
        case " ${FORBIDDEN_PORTS} ${USED_PORTS} " in
            *" ${port} "*) continue ;;
        esac
        if port_free "${port}"; then
            USED_PORTS="${USED_PORTS} ${port}"
            echo "${port}"
            return 0
        fi
    done
    echo "no free port found" >&2
    return 1
}

# The data plane refuses to pull a snapshot from 127.0.0.1, localhost, or ::1.
# Linux can bind 127.0.0.2; macOS cannot, so fall back to the primary address.
pull_host() {
    if "$(python_plain)" -c "import socket;s=socket.socket();s.bind(('127.0.0.2',0));s.close()" >/dev/null 2>&1; then
        echo "127.0.0.2"
        return 0
    fi
    "$(python_plain)" - <<'PY'
import socket
sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
try:
    sock.connect(("8.8.8.8", 80))
    print(sock.getsockname()[0])
except OSError:
    raise SystemExit(1)
finally:
    sock.close()
PY
}

# --------------------------------------------------------------------- build

build_bins() {
    (cd "${ROOT}" && cargo build --locked --release -p ih-gateway -p ih-mock -p ih-load)
    for binary in ih-gateway ih-mock ih-load; do
        [[ -x "${BIN_DIR}/${binary}" ]] || { echo "missing ${BIN_DIR}/${binary}" >&2; return 1; }
    done
}

make_master_key() { # <path>
    openssl rand -base64 32 > "$1"
    chmod 600 "$1"
}

# ------------------------------------------------------------------ gateway

# start_mock <logfile> [ih-mock arguments...]
start_mock() {
    local log=$1 line
    shift
    "${BIN_DIR}/ih-mock" --bind 127.0.0.1:0 "$@" > "${log}" 2>&1 &
    MOCK_PID=$!
    PIDS+=("${MOCK_PID}")
    MOCK_ADDR=""
    for _ in $(seq 1 150); do
        if grep -q "listening on" "${log}" 2>/dev/null; then
            line=$(grep "listening on" "${log}" | head -n 1)
            MOCK_ADDR=${line#*listening on }
            MOCK_ADDR=${MOCK_ADDR%% *}
            break
        fi
        if ! kill -0 "${MOCK_PID}" 2>/dev/null; then
            echo "ih-mock exited before it listened" >&2
            cat "${log}" >&2
            return 1
        fi
        sleep 0.1
    done
    if [[ -z "${MOCK_ADDR}" ]]; then
        echo "ih-mock did not listen" >&2
        cat "${log}" >&2
        return 1
    fi
    MOCK_STATS=""
    if grep -q "stats on" "${log}" 2>/dev/null; then
        line=$(grep "stats on" "${log}" | head -n 1)
        MOCK_STATS=${line#*stats on }
        MOCK_STATS=${MOCK_STATS%% *}
    fi
}

# start_gateway <logfile> <NAME=value>...
start_gateway() {
    local log=$1
    shift
    env "$@" "${BIN_DIR}/ih-gateway" > "${log}" 2>&1 &
    GATEWAY_PID=$!
    PIDS+=("${GATEWAY_PID}")
    PUBLIC_ADDR=""
    ADMIN_ADDR=""
    for _ in $(seq 1 150); do
        if grep -q "listening on" "${log}" 2>/dev/null; then
            PUBLIC_ADDR=$(sed -n 's/.*listening on \([^ ]*\) admin.*/\1/p' "${log}" | head -n 1)
            ADMIN_ADDR=$(sed -n 's/.* admin //p' "${log}" | head -n 1)
            break
        fi
        if ! kill -0 "${GATEWAY_PID}" 2>/dev/null; then
            echo "ih-gateway exited before it listened" >&2
            cat "${log}" >&2
            return 1
        fi
        sleep 0.1
    done
    if [[ -z "${PUBLIC_ADDR}" || -z "${ADMIN_ADDR}" ]]; then
        echo "ih-gateway did not listen" >&2
        cat "${log}" >&2
        return 1
    fi
    wait_ready
}

wait_ready() {
    local _
    for _ in $(seq 1 150); do
        if curl -fsS --max-time 2 "http://${ADMIN_ADDR}/readyz" >/dev/null 2>&1; then
            return 0
        fi
        if ! kill -0 "${GATEWAY_PID}" 2>/dev/null; then
            echo "ih-gateway exited before it was ready" >&2
            return 1
        fi
        sleep 0.1
    done
    echo "ih-gateway never became ready" >&2
    return 1
}

# metric <name> -> value, or "missing"
metric() {
    local body
    body=$(curl -fsS --max-time 5 "http://${ADMIN_ADDR}/metrics" 2>/dev/null || true)
    printf '%s\n' "${body}" \
        | awk -v name="$1" '$1 == name { print $2; found = 1 } END { if (!found) print "missing" }'
}

# metric_lines <regex>
metric_lines() {
    local body
    body=$(curl -fsS --max-time 5 "http://${ADMIN_ADDR}/metrics" 2>/dev/null || true)
    printf '%s\n' "${body}" | grep -E "$1" || true
}

# gateway_5xx -> total samples the gateway recorded with a 5xx status
gateway_5xx() {
    local body
    body=$(curl -fsS --max-time 5 "http://${ADMIN_ADDR}/metrics" 2>/dev/null || true)
    printf '%s\n' "${body}" \
        | awk '/^ih_request_duration_seconds_count\{/ {
                   split($1, parts, "status=\"");
                   split(parts[2], code, "\"");
                   if (code[1] + 0 >= 500) sum += $2
               }
               END { print sum + 0 }'
}

# ------------------------------------------------------------------- process

fd_count() {
    local out
    out=$(lsof -a -p "$1" -d 0-9999 2>/dev/null | tail -n +2 | wc -l | tr -d ' ' || true)
    printf '%s\n' "${out:-0}"
}

rss_kib() {
    ps -o rss= -p "$1" 2>/dev/null | tr -d ' ' || printf '0\n'
}

# conn_count <pid> <port> -> established TCP connections from pid to port
conn_count() {
    local out
    out=$(lsof -nP -a -p "$1" -iTCP:"$2" 2>/dev/null | tail -n +2 | wc -l | tr -d ' ' || true)
    printf '%s\n' "${out:-0}"
}

mock_active() {
    local body
    [[ -n "${MOCK_STATS}" ]] || { echo "no stats bind"; return 0; }
    body=$(curl -fsS --max-time 2 "http://${MOCK_STATS}/stats" 2>/dev/null | tr -d '\r' || true)
    printf '%s\n' "${body:-unreachable}"
}

# --------------------------------------------------------------------- redis

start_redis() { # <dir> <port> <password>
    local dir=$1 port=$2 password=$3 _
    mkdir -p "${dir}"
    redis-server --port "${port}" --bind 127.0.0.1 --requirepass "${password}" \
        --dir "${dir}" --save '' --appendonly no > "${dir}/redis.log" 2>&1 &
    REDIS_PID=$!
    REDIS_PORT="${port}"
    PIDS+=("${REDIS_PID}")
    for _ in $(seq 1 100); do
        if redis-cli -h 127.0.0.1 -p "${port}" -a "${password}" --no-auth-warning ping 2>/dev/null \
            | grep -q PONG; then
            return 0
        fi
        if ! kill -0 "${REDIS_PID}" 2>/dev/null; then
            cat "${dir}/redis.log" >&2
            return 1
        fi
        sleep 0.1
    done
    echo "redis did not answer on ${port}" >&2
    return 1
}

redis_alive() { # <password>
    redis-cli -h 127.0.0.1 -p "${REDIS_PORT}" -a "$1" --no-auth-warning ping 2>/dev/null \
        | grep -q PONG
}

# ------------------------------------------------------------------ postgres

start_postgres() { # <dir> <port> <dbname>
    local dir=$1 port=$2 db=$3
    mkdir -p "${dir}"
    PG_DIR="${dir}"
    PG_PORT="${port}"
    PG_DB="${db}"
    # Homebrew PostgreSQL on macOS refuses to start without a valid LC_ALL.
    initdb -D "${dir}/data" -U ih -A trust -E UTF8 --locale=C > "${dir}/initdb.log" 2>&1
    LC_ALL=C LANG=C pg_ctl -D "${dir}/data" -l "${dir}/pg.log" -w \
        -o "-p ${port} -h 127.0.0.1 -k ${dir}" start >/dev/null
    createdb -h 127.0.0.1 -p "${port}" -U ih "${db}"
}

stop_postgres() { # hard stop, no checkpoint: this is the chaos
    [[ -n "${PG_DIR}" ]] || return 0
    pg_ctl -D "${PG_DIR}/data" -m immediate -w stop >/dev/null 2>&1 || true
}

start_postgres_again() {
    LC_ALL=C LANG=C pg_ctl -D "${PG_DIR}/data" -l "${PG_DIR}/pg.log" -w \
        -o "-p ${PG_PORT} -h 127.0.0.1 -k ${PG_DIR}" start >/dev/null
}

pg_ready() {
    pg_isready -h 127.0.0.1 -p "${PG_PORT}" -U ih >/dev/null 2>&1
}

psql_q() { # <sql>
    psql -h 127.0.0.1 -p "${PG_PORT}" -U ih -d "${PG_DB}" -tAc "$1"
}

migrate_postgres() { # <database url>
    local url=$1 python
    python=$(python_control)
    (cd "${ROOT}/services/control" && "${python}" -c "
from ih_control.db.migrate import upgrade
upgrade('${url}')
")
}

pg_url() {
    echo "postgresql://ih@127.0.0.1:${PG_PORT}/${PG_DB}"
}

# ------------------------------------------------------------------- helpers

# json_field <file> <key> -> value from a one-line JSON file
json_field() {
    "$(python_plain)" - "$1" "$2" <<'PY'
import json, sys
try:
    with open(sys.argv[1], encoding="utf-8") as handle:
        print(json.load(handle).get(sys.argv[2], ""))
except Exception as err:  # noqa: BLE001 - the harness reports, it does not crash
    print(f"error: {err}")
PY
}
