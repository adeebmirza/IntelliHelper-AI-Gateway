#!/usr/bin/env bash
# Phase 1 lab inside one container. Records measurements. Does not change the gate.
# Access logs go to /dev/null so a full pipe cannot stall the process.
set -euo pipefail

out=/out
mkdir -p "$out"
key=$(mktemp)
chmod 600 "$key"
head -c 32 /dev/urandom | base64 -w 0 > "$key"
chmod 600 "$key"

pids=()
stop_all() {
    local pid
    for pid in "${pids[@]}"; do
        kill "$pid" 2>/dev/null || true
    done
    for pid in "${pids[@]}"; do
        wait "$pid" 2>/dev/null || true
    done
    pids=()
    rm -f "$key"
}
trap stop_all EXIT

rss_kib() {
    awk '/^VmRSS:/ { print $2 }' "/proc/$1/status"
}

wait_listen() {
    local file=$1 pid=$2
    local _
    for _ in $(seq 1 100); do
        if grep -q "listening on" "$file"; then
            return 0
        fi
        if ! kill -0 "$pid" 2>/dev/null; then
            echo "process $pid exited before listen" >&2
            cat "$file" >&2
            return 1
        fi
        sleep 0.1
    done
    echo "process $pid did not listen" >&2
    cat "$file" >&2
    return 1
}

{
    echo "commit=${IH_GIT_COMMIT:-unknown}"
    echo "uname=$(uname -a)"
    echo "nproc=$(nproc)"
    awk '/MemTotal|MemAvailable/ { print }' /proc/meminfo
    echo "cpu.max=$(cat /sys/fs/cgroup/cpu.max 2>/dev/null || echo missing)"
    echo "cpuset=$(cat /sys/fs/cgroup/cpuset.cpus.effective 2>/dev/null || echo missing)"
    echo "memory.max=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || echo missing)"
    date -u +"start=%Y-%m-%dT%H:%M:%SZ"
} > "$out/hardware.txt"

# Idle RSS: release process, bench off, empty snapshot, 60s after listen.
IH_MASTER_KEY_FILE="$key" \
IH_BIND=127.0.0.1:8080 \
IH_ADMIN_BIND=127.0.0.1:8081 \
    ih-gateway >"$out/idle.err" 2>&1 &
idle_pid=$!
pids+=("$idle_pid")
wait_listen "$out/idle.err" "$idle_pid"
sleep 60
rss_kib "$idle_pid" > "$out/idle_rss_kib.txt"
date -u +"idle_read=%Y-%m-%dT%H:%M:%SZ" >> "$out/hardware.txt"
kill "$idle_pid" 2>/dev/null || true
wait "$idle_pid" 2>/dev/null || true
pids=()

prefix='{"id":"lab","object":"chat.completion","choices":[{"message":{"content":"'
suffix='"}}]}'
pad=$((1024 - ${#prefix} - ${#suffix}))
if (( pad < 1 )); then
    echo "response envelope is longer than 1024 bytes" >&2
    exit 1
fi
{
    printf '%s' "$prefix"
    # shellcheck disable=SC2046
    printf 'a%.0s' $(seq 1 "$pad")
    printf '%s' "$suffix"
} > "$out/body.json"
bytes=$(wc -c < "$out/body.json" | tr -d ' ')
if [[ "$bytes" != "1024" ]]; then
    echo "response body is $bytes bytes" >&2
    exit 1
fi

ih-mock --bind 127.0.0.1:19090 --stats-bind 127.0.0.1:19091 --no-record \
    --body-file "$out/body.json" >"$out/mock.log" 2>&1 &
mock_pid=$!
pids+=("$mock_pid")
wait_listen "$out/mock.log" "$mock_pid"

IH_MASTER_KEY_FILE="$key" \
IH_BIND=127.0.0.1:8080 \
IH_ADMIN_BIND=127.0.0.1:8081 \
IH_BENCH_OPEN=1 \
IH_UPSTREAM_BASE_URL=http://127.0.0.1:19090/v1 \
IH_UPSTREAM_API_KEY=lab \
    ih-gateway >/dev/null 2>"$out/gateway.err" &
gw_pid=$!
pids+=("$gw_pid")
wait_listen "$out/gateway.err" "$gw_pid"
ready=0
for _ in $(seq 1 100); do
    if curl -fsS --max-time 1 http://127.0.0.1:8081/readyz >/dev/null 2>&1; then
        ready=1
        break
    fi
    if ! kill -0 "$gw_pid" 2>/dev/null; then
        echo "gateway exited before ready" >&2
        cat "$out/gateway.err" >&2
        exit 1
    fi
    sleep 0.1
done
if [[ "$ready" != "1" ]]; then
    echo "gateway did not become ready" >&2
    exit 1
fi

date -u +"load_start=%Y-%m-%dT%H:%M:%SZ" >> "$out/hardware.txt"
set +e
ih-load --target 127.0.0.1:8080 --metrics 127.0.0.1:8081 \
    --rps 5000 --seconds 60 --concurrency 512 --body-bytes 1024 \
    >"$out/load.txt" 2>"$out/load.err"
echo $? > "$out/load.exit"
set -e
date -u +"load_end=%Y-%m-%dT%H:%M:%SZ" >> "$out/hardware.txt"
curl -fsS --max-time 5 http://127.0.0.1:8081/metrics > "$out/metrics.txt"

date -u +"direct_start=%Y-%m-%dT%H:%M:%SZ" >> "$out/hardware.txt"
set +e
ih-load --target 127.0.0.1:19090 --metrics 127.0.0.1:8081 \
    --rps 5000 --seconds 60 --concurrency 512 --body-bytes 1024 \
    >"$out/direct.txt" 2>"$out/direct.err"
echo $? > "$out/direct.exit"
set -e
date -u +"direct_end=%Y-%m-%dT%H:%M:%SZ" >> "$out/hardware.txt"

kill "$gw_pid" 2>/dev/null || true
kill "$mock_pid" 2>/dev/null || true
wait "$gw_pid" 2>/dev/null || true
wait "$mock_pid" 2>/dev/null || true
pids=()

ih-mock --bind 127.0.0.1:19090 --stats-bind 127.0.0.1:19091 --no-record \
    --pace-ms 1000 --pace-chunks 30 >"$out/mock-stream.log" 2>&1 &
mock_pid=$!
pids+=("$mock_pid")
wait_listen "$out/mock-stream.log" "$mock_pid"

IH_MASTER_KEY_FILE="$key" \
IH_BIND=127.0.0.1:8080 \
IH_ADMIN_BIND=127.0.0.1:8081 \
IH_BENCH_OPEN=1 \
IH_UPSTREAM_BASE_URL=http://127.0.0.1:19090/v1 \
IH_UPSTREAM_API_KEY=lab \
    ih-gateway >/dev/null 2>"$out/gateway-stream.err" &
gw_pid=$!
pids+=("$gw_pid")
wait_listen "$out/gateway-stream.err" "$gw_pid"
ready=0
for _ in $(seq 1 100); do
    if curl -fsS --max-time 1 http://127.0.0.1:8081/readyz >/dev/null 2>&1; then
        ready=1
        break
    fi
    sleep 0.1
done
if [[ "$ready" != "1" ]]; then
    echo "stream gateway did not become ready" >&2
    exit 1
fi

rss_kib "$gw_pid" > "$out/stream_rss_before_kib.txt"
: > "$out/stream_rss.txt"
(
    while kill -0 "$gw_pid" 2>/dev/null; do
        echo "$(date -u +%H:%M:%S) $(rss_kib "$gw_pid")" >> "$out/stream_rss.txt"
        sleep 1
    done
) &
sampler=$!
pids+=("$sampler")

date -u +"stream_start=%Y-%m-%dT%H:%M:%SZ" >> "$out/hardware.txt"
set +e
ih-load --mode stream --target 127.0.0.1:8080 --concurrency 1000 --seconds 45 \
    >"$out/stream.txt" 2>"$out/stream.err"
echo $? > "$out/stream.exit"
set -e
date -u +"stream_end=%Y-%m-%dT%H:%M:%SZ" >> "$out/hardware.txt"

: > "$out/mock_active.txt"
for _ in $(seq 1 20); do
    body=$(curl -fsS --max-time 1 http://127.0.0.1:19091/stats || true)
    printf '%s\n' "$body" >> "$out/mock_active.txt"
    if printf '%s' "$body" | grep -qx 'active 0'; then
        break
    fi
    sleep 0.5
done

rss_kib "$gw_pid" > "$out/stream_rss_after_kib.txt"
date -u +"end=%Y-%m-%dT%H:%M:%SZ" >> "$out/hardware.txt"
echo done > "$out/DONE"
