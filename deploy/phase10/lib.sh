#!/usr/bin/env bash
# Shared process, sampling, and file helpers for the Phase 10 harnesses.
# Source this file. It is not a harness and does nothing on its own.
#
# Everything binds to 127.0.0.1:0 (ephemeral) and reads the bound address back
# out of the process log, so a harness can never collide with a developer's
# dev stack on 5432/5433/6379/8000/8080.
#
# Environment knobs shared by every harness:
#   PHASE10_SKIP_BUILD=1        use the binaries already in target/release
#   PHASE10_LAB_HOST=1          the runner declares this is the lab gate host
#   PHASE10_KEEP_WORKDIR=1      keep the scratch directory (logs, raw samples)
#   PHASE10_KEEP_GATEWAY_LOG=1  keep the gateway access log instead of /dev/null
#   PHASE10_REDIS_URL=...       exported as IH_REDIS_URL (lease store)
#   PHASE10_DATABASE_URL=...    exported as IH_DATABASE_URL (usage sink)
#   PHASE10_NOFILE=65536        soft RLIMIT_NOFILE for the harness processes

P10_HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
P10_ROOT=$(cd "${P10_HERE}/../.." && pwd)

P10_WORKDIR=""
P10_MOCK_PID=""
P10_MOCK_ADDR=""
P10_MOCK_STATS=""
P10_GW_PID=""
P10_GW_PUBLIC=""
P10_GW_ADMIN=""
P10_EXTRA_PIDS=()

p10_log() { printf '[phase10] %s\n' "$*" >&2; }

p10_die() {
    printf '[phase10] error: %s\n' "$*" >&2
    exit 1
}

p10_now_ms() {
    if command -v perl >/dev/null 2>&1; then
        perl -MTime::HiRes=time -e 'printf "%d\n", time() * 1000'
    else
        python3 -c 'import time; print(int(time.time() * 1000))'
    fi
}

p10_build() {
    if [[ "${PHASE10_SKIP_BUILD:-0}" == "1" ]]; then
        p10_log "PHASE10_SKIP_BUILD=1, using the binaries already in target/release"
        return 0
    fi
    p10_log "cargo build --locked --release -p ih-gateway -p ih-mock -p ih-load"
    (cd "${P10_ROOT}" && cargo build --locked --release -p ih-gateway -p ih-mock -p ih-load) \
        || p10_die "release build failed; fix it or set PHASE10_SKIP_BUILD=1"
}

p10_bin() {
    local name=$1
    local path="${P10_ROOT}/target/release/${name}"
    [[ -x "${path}" ]] || p10_die "missing ${path}; run without PHASE10_SKIP_BUILD=1"
    printf '%s' "${path}"
}

# Creates the scratch directory. It assigns P10_WORKDIR in the *calling* shell
# (p10_cleanup and p10_master_key read it) and also prints the path. Call it
# as `p10_workdir >/dev/null; WORKDIR=${P10_WORKDIR}` — a plain
# `WORKDIR=$(p10_workdir)` would run it in a subshell and leave P10_WORKDIR
# empty in the harness.
p10_workdir() {
    P10_WORKDIR=$(mktemp -d "${TMPDIR:-/tmp}/phase10.XXXXXX")
    printf '%s' "${P10_WORKDIR}"
}

p10_cleanup() {
    local pid
    for pid in "${P10_EXTRA_PIDS[@]:-}"; do
        [[ -n "${pid}" ]] || continue
        kill "${pid}" 2>/dev/null || true
    done
    for pid in "${P10_GW_PID}" "${P10_MOCK_PID}"; do
        [[ -n "${pid}" ]] || continue
        kill "${pid}" 2>/dev/null || true
        wait "${pid}" 2>/dev/null || true
    done
    P10_GW_PID=""
    P10_MOCK_PID=""
    if [[ -n "${P10_WORKDIR}" && -d "${P10_WORKDIR}" && "${PHASE10_KEEP_WORKDIR:-0}" != "1" ]]; then
        rm -rf "${P10_WORKDIR}"
    fi
}

p10_trap() { trap p10_cleanup EXIT INT TERM; }

p10_raise_nofile() {
    local want=${PHASE10_NOFILE:-65536}
    local current
    current=$(ulimit -n)
    # Never lower an already generous limit; macOS starts at 1048575 and the
    # kernel caps a process at kern.maxfilesperproc.
    if [[ "${current}" != "unlimited" ]] && (( current < want )); then
        ulimit -n "${want}" 2>/dev/null || ulimit -n unlimited 2>/dev/null || true
    fi
    printf '%s' "$(ulimit -n)"
}

p10_master_key() {
    local key="${P10_WORKDIR}/master.key"
    if [[ ! -s "${key}" ]]; then
        openssl rand -base64 32 > "${key}" 2>/dev/null \
            || python3 -c 'import base64,os;print(base64.b64encode(os.urandom(32)).decode())' > "${key}"
        chmod 600 "${key}"
    fi
    printf '%s' "${key}"
}

# p10_start_mock <logfile> [ih-mock arguments...]
# The mock prints its public address and, when --stats-bind is given, its
# stats address on two separate lines. Both are waited for.
p10_start_mock() {
    local log=$1
    shift
    local bin
    bin=$(p10_bin ih-mock)
    "${bin}" "$@" > "${log}" 2>&1 &
    P10_MOCK_PID=$!
    local addr="" stats=""
    local _
    for _ in $(seq 1 100); do
        if grep -q "listening on" "${log}" 2>/dev/null; then
            addr=$(sed -n 's/.*listening on //p' "${log}" | head -n 1)
            break
        fi
        if ! kill -0 "${P10_MOCK_PID}" 2>/dev/null; then
            cat "${log}" >&2
            p10_die "ih-mock exited before it listened"
        fi
        sleep 0.1
    done
    [[ -n "${addr}" ]] || { cat "${log}" >&2; p10_die "ih-mock did not listen"; }
    for _ in $(seq 1 100); do
        if grep -q "stats on" "${log}" 2>/dev/null; then
            stats=$(sed -n 's/.*stats on //p' "${log}" | head -n 1)
            break
        fi
        if ! kill -0 "${P10_MOCK_PID}" 2>/dev/null; then
            break
        fi
        sleep 0.1
    done
    P10_MOCK_ADDR=${addr}
    P10_MOCK_STATS=${stats}
}

p10_stop_mock() {
    [[ -n "${P10_MOCK_PID}" ]] || return 0
    kill "${P10_MOCK_PID}" 2>/dev/null || true
    wait "${P10_MOCK_PID}" 2>/dev/null || true
    P10_MOCK_PID=""
}

# p10_start_gateway <logfile> <snapshot-path|->
# IH_SNAPSHOT_DEV=1 and IH_SNAPSHOT_PATH are set only when a snapshot is given.
# IH_CONTROL_SNAPSHOT_URL points at loopback so the background pull is
# disabled: the process must never dial 127.0.0.1:8001, and a 2 second DNS
# failure for an unresolvable control host would only add noise.
p10_start_gateway() {
    local log=$1
    local snapshot=$2
    local bin
    bin=$(p10_bin ih-gateway)
    local -a envv=(
        "IH_MASTER_KEY_FILE=$(p10_master_key)"
        "IH_BIND=127.0.0.1:0"
        "IH_ADMIN_BIND=127.0.0.1:0"
        "IH_REPLICA_COUNT=${PHASE10_REPLICA_COUNT:-1}"
        "IH_CONTROL_SNAPSHOT_URL=http://127.0.0.1:8001/internal/snapshot"
        "IH_REQUEST_LOG_SAMPLE=${PHASE10_REQUEST_LOG_SAMPLE:-1}"
    )
    if [[ "${snapshot}" != "-" ]]; then
        envv+=("IH_SNAPSHOT_DEV=1" "IH_SNAPSHOT_PATH=${snapshot}")
    fi
    [[ -n "${PHASE10_REDIS_URL:-}" ]] && envv+=("IH_REDIS_URL=${PHASE10_REDIS_URL}")
    [[ -n "${PHASE10_DATABASE_URL:-}" ]] && envv+=("IH_DATABASE_URL=${PHASE10_DATABASE_URL}")
    if [[ "${PHASE10_KEEP_GATEWAY_LOG:-0}" == "1" ]]; then
        env "${envv[@]}" "${bin}" > "${log}.stdout" 2> "${log}" &
    else
        # The access log is one line per request. A full pipe would stall the
        # process, so it goes to /dev/null exactly like deploy/load/lab.sh.
        env "${envv[@]}" "${bin}" > /dev/null 2> "${log}" &
    fi
    P10_GW_PID=$!
    local public="" admin=""
    local _
    for _ in $(seq 1 150); do
        if grep -q "listening on" "${log}" 2>/dev/null; then
            public=$(sed -n 's/.*listening on \([^ ]*\) admin.*/\1/p' "${log}" | head -n 1)
            admin=$(sed -n 's/.* admin //p' "${log}" | head -n 1)
            break
        fi
        if ! kill -0 "${P10_GW_PID}" 2>/dev/null; then
            cat "${log}" >&2
            p10_die "ih-gateway exited before it listened"
        fi
        sleep 0.1
    done
    [[ -n "${public}" && -n "${admin}" ]] || { cat "${log}" >&2; p10_die "ih-gateway did not listen"; }
    P10_GW_PUBLIC=${public}
    P10_GW_ADMIN=${admin}
}

p10_stop_gateway() {
    [[ -n "${P10_GW_PID}" ]] || return 0
    kill "${P10_GW_PID}" 2>/dev/null || true
    wait "${P10_GW_PID}" 2>/dev/null || true
    P10_GW_PID=""
}

p10_wait_ready() {
    local admin=$1
    local _
    for _ in $(seq 1 150); do
        if curl -fsS --max-time 1 "http://${admin}/readyz" >/dev/null 2>&1; then
            return 0
        fi
        kill -0 "${P10_GW_PID}" 2>/dev/null || return 1
        sleep 0.1
    done
    return 1
}

p10_rss_kib() {
    local pid=$1
    if [[ -r "/proc/${pid}/status" ]]; then
        awk '/^VmRSS:/ { print $2 }' "/proc/${pid}/status"
    else
        ps -o rss= -p "${pid}" 2>/dev/null | tr -d ' '
    fi
}

# Open file descriptors of one process. Linux reads /proc, everything else asks
# lsof for one record per descriptor.
p10_fd_count() {
    local pid=$1
    if [[ -d "/proc/${pid}/fd" ]]; then
        ls -1 "/proc/${pid}/fd" 2>/dev/null | wc -l | tr -d ' '
    else
        lsof -p "${pid}" -F f 2>/dev/null | grep -c '^f'
    fi
}

p10_scrape_metrics() {
    local admin=$1
    local out=$2
    curl -fsS --max-time 15 "http://${admin}/metrics" > "${out}"
}

p10_metric() {
    local file=$1
    local name=$2
    awk -v n="${name}" '$1 == n { print $2; exit }' "${file}"
}

# p10_mock_stats_raw <addr>
# ih-mock's stats handler writes its response and closes without ever reading
# the request. A client that sends a request therefore leaves unread bytes in
# the server's receive buffer, the close becomes a TCP reset, and curl loses the
# body roughly half the time. This fallback opens a socket and reads without
# sending anything, so the close is a clean FIN and the body always arrives.
p10_mock_stats_raw() {
    local addr=$1
    python3 - "${addr}" <<'PY'
import socket
import sys

host, _, port = sys.argv[1].rpartition(":")
try:
    sock = socket.create_connection((host, int(port)), 2)
except (OSError, ValueError):
    raise SystemExit(0)
sock.settimeout(2)
chunks = []
try:
    while True:
        block = sock.recv(4096)
        if not block:
            break
        chunks.append(block)
except OSError:
    pass
finally:
    sock.close()
sys.stdout.write(b"".join(chunks).decode("utf-8", "replace"))
PY
}

p10_mock_active() {
    local stats=$1
    [[ -n "${stats}" ]] || return 0
    local out
    out=$(curl -fsS --max-time 2 "http://${stats}/stats" 2>/dev/null || true)
    if [[ -z "${out}" ]]; then
        out=$(p10_mock_stats_raw "${stats}" 2>/dev/null || true)
    fi
    printf '%s\n' "${out}" | awk '/^active /{ print $2; exit }'
}

# p10_run <deadline-seconds> <stdout-file> <stderr-file> <command...>
# Runs a command with a wall-clock cap. `timeout` is used when present; the
# fallback is a polling watchdog so a wedged client cannot hang a lab run.
p10_run() {
    local limit=$1
    local out=$2
    local err=$3
    shift 3
    if command -v timeout >/dev/null 2>&1; then
        timeout "${limit}" "$@" > "${out}" 2> "${err}"
        return $?
    fi
    "$@" > "${out}" 2> "${err}" &
    local pid=$!
    local started
    started=$(p10_now_ms)
    while kill -0 "${pid}" 2>/dev/null; do
        if (( $(p10_now_ms) - started > limit * 1000 )); then
            kill "${pid}" 2>/dev/null || true
            wait "${pid}" 2>/dev/null || true
            return 124
        fi
        sleep 0.5
    done
    wait "${pid}"
    return $?
}

p10_kv() {
    local file=$1
    shift
    printf '%s\n' "$*" >> "${file}"
}

# p10_write_fixture <path> <bytes>
# The same shape deploy/load/lab.sh uses: a chat.completion body of exactly
# <bytes> bytes. The response size is a fixed fixture; the body-size curve
# varies the *request* body, which is what ih-load --body-bytes controls.
p10_write_fixture() {
    local path=$1
    local size=$2
    python3 - "${path}" "${size}" <<'PY'
import sys

path, size = sys.argv[1], int(sys.argv[2])
prefix = b'{"id":"lab","object":"chat.completion","choices":[{"message":{"content":"'
suffix = b'"}}]}'
pad = size - len(prefix) - len(suffix)
if pad < 0:
    raise SystemExit("fixture size is below the chat envelope")
with open(path, "wb") as handle:
    handle.write(prefix + b"a" * pad + suffix)
PY
}

# p10_mksnapshot <snapshot> <token> <upstream> [mksnapshot.py arguments...]
p10_mksnapshot() {
    local snapshot=$1
    local token=$2
    local upstream=$3
    shift 3
    python3 "${P10_HERE}/mksnapshot.py" \
        --snapshot "${snapshot}" \
        --token "${token}" \
        --upstream "${upstream}" \
        "$@"
}

# p10_write_json <path> <json-text>
p10_write_json() {
    local path=$1
    local body=$2
    printf '%s\n' "${body}" > "${path}"
}

