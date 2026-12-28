#!/usr/bin/env bash
# Start the local stack: ih-control, ih-gateway, and the console.
# Usage: ./dev.sh [start|status|stop|restart]
# Ctrl+C stops only the processes this invocation started.
# ./dev.sh stop stops the stack even if it was already running.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"
DEV="$ROOT/.dev"
LOGS="$DEV/logs"
mkdir -p "$LOGS" "$DEV/bootstrap"
chmod 700 "$DEV" "$DEV/bootstrap" "$LOGS"

STARTED_PIDS=()

usage() {
  echo "Usage: ./dev.sh [start|status|stop|restart]" >&2
}

listener_pid() {
  local port="$1" pids
  pids="$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null || true)"
  printf '%s\n' "$pids" | awk 'NR==1 { print; exit }'
}

cmd_of() {
  ps -p "$1" -o command= 2>/dev/null || true
}

cwd_of() {
  lsof -a -p "$1" -d cwd -Fn 2>/dev/null | awk 'substr($0,1,1)=="n" { sub(/^n/,""); print; exit }'
}

is_control() {
  local pid="$1" cmd cwd
  cmd="$(cmd_of "$pid")"
  cwd="$(cwd_of "$pid")"
  [[ "$cwd" == "$ROOT" ]] || return 1
  case "$cmd" in
    *run_control.py|*run-control.py|*ih_control*) return 0 ;;
    *) return 1 ;;
  esac
}

is_gateway() {
  local pid="$1" cmd cwd
  cmd="$(cmd_of "$pid")"
  cwd="$(cwd_of "$pid")"
  [[ "$cwd" == "$ROOT" && "$cmd" == *ih-gateway* ]]
}

is_console() {
  local pid="$1" cmd cwd
  cmd="$(cmd_of "$pid")"
  cwd="$(cwd_of "$pid")"
  [[ "$cwd" == "$ROOT/apps/console" && "$cmd" == *vite* ]]
}

stop_pid() {
  local pid="$1" parent pc
  [[ -n "$pid" ]] || return 0
  parent="$(ps -p "$pid" -o ppid= 2>/dev/null | tr -d ' ' || true)"
  pkill -TERM -P "$pid" 2>/dev/null || true
  kill -TERM "$pid" 2>/dev/null || true
  if [[ -n "${parent:-}" && "$parent" != "1" ]]; then
    pc="$(cmd_of "$parent")"
    if [[ "$pc" == *cargo* || "$pc" == *"npm run dev"* || "$pc" == *run_control.py ]]; then
      kill -TERM "$parent" 2>/dev/null || true
    fi
  fi
}

cleanup() {
  local pid
  for pid in "${STARTED_PIDS[@]+"${STARTED_PIDS[@]}"}"; do
    stop_pid "$pid"
  done
}

python_bin() {
  if [[ -x "$DEV/venv/bin/python" ]] && "$DEV/venv/bin/python" -c "import ih_control" 2>/dev/null; then
    echo "$DEV/venv/bin/python"
    return
  fi
  if [[ -x /tmp/ih-control-venv/bin/python ]] && /tmp/ih-control-venv/bin/python -c "import ih_control" 2>/dev/null; then
    echo /tmp/ih-control-venv/bin/python
    return
  fi
  local py=""
  if command -v python3.12 >/dev/null 2>&1; then
    py="$(command -v python3.12)"
  elif [[ -x "$HOME/.local/bin/python3.12" ]]; then
    py="$HOME/.local/bin/python3.12"
  fi
  if [[ -z "$py" ]]; then
    echo "Python 3.12 is required to run ih-control." >&2
    exit 1
  fi
  echo "Creating $DEV/venv and installing ih-control..." >&2
  "$py" -m venv "$DEV/venv"
  # python_bin's path is captured from stdout. Pip's transcript must stay on stderr.
  "$DEV/venv/bin/pip" install -e "$ROOT/services/control" >&2
  echo "$DEV/venv/bin/python"
}

ensure_env() {
  if [[ ! -f "$DEV/env" ]]; then
    if [[ -f /tmp/ih-control.env ]]; then
      cp /tmp/ih-control.env "$DEV/env"
    else
      local token
      token="$(openssl rand -hex 24)"
      cat >"$DEV/env" <<EOF
IH_MASTER_KEY_FILE=$ROOT/deploy/secrets/ih_master_key
IH_DATABASE_URL=postgresql+psycopg://$(whoami)@127.0.0.1:5432/ih
IH_REDIS_URL=redis://127.0.0.1:6379/0
IH_BOOTSTRAP_ADMIN_EMAIL=owner@localhost
IH_INTERNAL_TOKEN=$token
IH_DEV_INSECURE_COOKIES=1
IH_BOOTSTRAP_PASSWORD_PATH=$DEV/bootstrap/password
IH_CONSOLE_DIST=$ROOT/apps/console/dist
EOF
    fi
    chmod 600 "$DEV/env"
  fi
  set -a
  # shellcheck disable=SC1091
  source "$DEV/env"
  set +a
  : "${IH_MASTER_KEY_FILE:?IH_MASTER_KEY_FILE is missing from .dev/env}"
  : "${IH_DATABASE_URL:?IH_DATABASE_URL is missing from .dev/env}"
  : "${IH_REDIS_URL:?IH_REDIS_URL is missing from .dev/env}"
  : "${IH_BOOTSTRAP_ADMIN_EMAIL:?IH_BOOTSTRAP_ADMIN_EMAIL is missing from .dev/env}"
  : "${IH_INTERNAL_TOKEN:?IH_INTERNAL_TOKEN is missing from .dev/env}"
  if [[ ${#IH_INTERNAL_TOKEN} -lt 32 ]]; then
    echo "IH_INTERNAL_TOKEN in .dev/env must be at least 32 characters." >&2
    exit 1
  fi
  if [[ ! -f "$IH_MASTER_KEY_FILE" ]]; then
    echo "Master key file is missing: $IH_MASTER_KEY_FILE" >&2
    exit 1
  fi
  local mode
  mode="$(stat -f '%Lp' "$IH_MASTER_KEY_FILE")"
  if [[ "$mode" != "600" ]]; then
    chmod 600 "$IH_MASTER_KEY_FILE"
  fi
  export IH_DEV_INSECURE_COOKIES="${IH_DEV_INSECURE_COOKIES:-1}"
  export IH_CONSOLE_DIST="${IH_CONSOLE_DIST:-$ROOT/apps/console/dist}"
  if [[ -n "${IH_BOOTSTRAP_PASSWORD_PATH:-}" ]]; then
    mkdir -p "$(dirname "$IH_BOOTSTRAP_PASSWORD_PATH")"
    chmod 700 "$(dirname "$IH_BOOTSTRAP_PASSWORD_PATH")"
  fi
}

preflight() {
  "$PY" - <<'PY'
import os
import sys

import psycopg
from redis import Redis

db = os.environ["IH_DATABASE_URL"].replace("postgresql+psycopg", "postgresql", 1)
try:
    psycopg.connect(db, connect_timeout=3).close()
except psycopg.OperationalError as err:
    text = str(err)
    if "does not exist" not in text:
        print("Postgres is not reachable with IH_DATABASE_URL.", file=sys.stderr)
        print(err.__class__.__name__, file=sys.stderr)
        sys.exit(1)
    name = db.rsplit("/", 1)[-1].split("?", 1)[0]
    if not name.replace("_", "").isalnum():
        print("Refusing to create a database with this name.", file=sys.stderr)
        sys.exit(1)
    admin = db.rsplit("/", 1)[0] + "/postgres"
    with psycopg.connect(admin, connect_timeout=3, autocommit=True) as conn:
        conn.execute(f'CREATE DATABASE "{name}"')
    print(f"Created Postgres database {name}.")

url = os.environ["IH_REDIS_URL"]
kwargs = {"socket_connect_timeout": 2, "socket_timeout": 2}
if url.startswith("rediss") and os.environ.get("IH_REDIS_TLS_INSECURE", "") in {"1", "true", "TRUE", "yes"}:
    kwargs["ssl_cert_reqs"] = "none"
try:
    client = Redis.from_url(url, **kwargs)
    if client.ping() is not True:
        raise RuntimeError("ping")
except Exception as err:
    print("Redis is not reachable with IH_REDIS_URL.", file=sys.stderr)
    print(err.__class__.__name__, file=sys.stderr)
    sys.exit(1)
PY
}

write_control_launcher() {
  cat >"$DEV/run_control.py" <<'PY'
"""Local ih-control. Public and private ports come from the environment."""

import os
import sys
import threading

import uvicorn

from ih_control.__main__ import _start_usage_jobs
from ih_control.bootstrap import BootstrapError, bootstrap_owner
from ih_control.db.migrate import upgrade
from ih_control.keys import MasterKeyError
from ih_control.main import create_app, create_private_app
from ih_control.runtime import open_runtime
from ih_control.settings import settings_from_env


def main() -> None:
    settings = settings_from_env()
    host = os.environ.get("IH_BIND_HOST", "127.0.0.1")
    public_port = int(os.environ["IH_PUBLIC_PORT"])
    private_port = int(os.environ["IH_PRIVATE_PORT"])
    try:
        upgrade(settings.database_url or "")
        runtime = open_runtime(settings)
        db = runtime.sessions()
        try:
            bootstrap_owner(db, settings)
        finally:
            db.close()
    except (MasterKeyError, BootstrapError, RuntimeError) as err:
        print(err, file=sys.stderr)
        sys.exit(1)
    if settings.compiler_enabled and runtime.compiler is not None:
        runtime.compiler.start()
    _start_usage_jobs(runtime)
    public = create_app(runtime)
    private = create_private_app(runtime)
    thread = threading.Thread(
        target=lambda: uvicorn.run(private, host=host, port=private_port, access_log=False),
        name="ih-control-private",
        daemon=True,
    )
    thread.start()
    uvicorn.run(public, host=host, port=public_port, access_log=False)


if __name__ == "__main__":
    main()
PY
}

wait_http() {
  local url="$1" tries="${2:-60}" i
  for ((i = 0; i < tries; i++)); do
    if curl -fsS -o /dev/null --max-time 2 "$url" 2>/dev/null; then
      return 0
    fi
    sleep 0.5
  done
  return 1
}

export_snapshot() {
  IH_SNAPSHOT_OUT="$DEV/snapshot.json" "$PY" - <<'PY'
import os
from pathlib import Path

from ih_control.crypto.provider import LocalMasterKey
from ih_control.keys import load_master_key
from redis import Redis

url = os.environ["IH_REDIS_URL"]
kwargs = {"decode_responses": False, "socket_connect_timeout": 2, "socket_timeout": 2}
if url.startswith("rediss") and os.environ.get("IH_REDIS_TLS_INSECURE", "") in {"1", "true", "TRUE", "yes"}:
    kwargs["ssl_cert_reqs"] = "none"
blob = Redis.from_url(url, **kwargs).get("ih:snapshot:current")
out = Path(os.environ["IH_SNAPSHOT_OUT"])
if not blob:
    data = Path("contracts/fixtures/snapshot/minimal.json").read_bytes()
    print("Gateway snapshot: Redis has no published snapshot yet, using the empty fixture.")
else:
    key = LocalMasterKey(load_master_key(os.environ["IH_MASTER_KEY_FILE"]))
    _major, _minor, revision, data = key.open_snapshot(blob)
    print(f"Gateway snapshot: revision {revision}.")
fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
try:
    os.write(fd, data)
finally:
    os.close(fd)
os.chmod(out, 0o600)
PY
}

write_vite_config() {
  local port="$1" api_port="$2"
  cat >"$DEV/console.vite.config.mjs" <<EOF
import base from "$ROOT/apps/console/vite.config.mjs";

export default {
  ...base,
  server: {
    ...(base.server ?? {}),
    host: "127.0.0.1",
    port: $port,
    strictPort: true,
    proxy: {
      "/api": { target: "http://127.0.0.1:$api_port", changeOrigin: false },
    },
  },
};
EOF
}

launch() {
  local name="$1" log="$2"
  shift 2
  set -m
  "$@" >"$log" 2>&1 &
  local pid=$!
  set +m
  STARTED_PIDS+=("$pid")
  echo "$pid" >"$DEV/$name.pid"
  echo "$pid"
}

discover() {
  CONTROL_PID=""
  CONTROL_PORT=""
  PRIVATE_PORT=""
  GATEWAY_PID=""
  GATEWAY_PORT=""
  CONSOLE_PID=""
  CONSOLE_PORT=""
  local port pid
  for port in 8010 8000; do
    pid="$(listener_pid "$port")"
    if [[ -n "$pid" ]] && is_control "$pid"; then
      CONTROL_PID="$pid"
      CONTROL_PORT="$port"
      break
    fi
  done
  if [[ -n "$CONTROL_PORT" ]]; then
    for port in 8011 8001; do
      pid="$(listener_pid "$port")"
      if [[ -n "$pid" && "$pid" == "$CONTROL_PID" ]]; then
        PRIVATE_PORT="$port"
        break
      fi
    done
  fi
  for port in 8080 8082; do
    pid="$(listener_pid "$port")"
    if [[ -n "$pid" ]] && is_gateway "$pid"; then
      GATEWAY_PID="$pid"
      GATEWAY_PORT="$port"
      break
    fi
  done
  for port in 5174 5173 5175; do
    pid="$(listener_pid "$port")"
    if [[ -n "$pid" ]] && is_console "$pid"; then
      CONSOLE_PID="$pid"
      CONSOLE_PORT="$port"
      break
    fi
  done
}

pick_free_pair() {
  local a1="$1" b1="$2" a2="$3" b2="$4" pid
  pid="$(listener_pid "$a1")"
  local pidb
  pidb="$(listener_pid "$b1")"
  if [[ -z "$pid" && -z "$pidb" ]]; then
    echo "$a1 $b1"
    return
  fi
  pid="$(listener_pid "$a2")"
  pidb="$(listener_pid "$b2")"
  if [[ -z "$pid" && -z "$pidb" ]]; then
    echo "$a2 $b2"
    return
  fi
  return 1
}

pick_free_port() {
  local port
  for port in "$@"; do
    if [[ -z "$(listener_pid "$port")" ]]; then
      echo "$port"
      return
    fi
  done
  return 1
}

print_urls() {
  echo
  echo "Console   http://127.0.0.1:${CONSOLE_PORT}/"
  echo "Control   http://127.0.0.1:${CONTROL_PORT}/"
  echo "Gateway   http://127.0.0.1:${GATEWAY_PORT}/"
  echo
  echo "Sign in as ${IH_BOOTSTRAP_ADMIN_EMAIL}."
  echo "On a brand-new database, the first password is written once to ${IH_BOOTSTRAP_PASSWORD_PATH:-the bootstrap password file}."
  echo "Call models on the gateway with a virtual key: POST /v1/chat/completions."
  echo "The gateway reads its routes from the snapshot taken when it starts."
  echo "After route changes, run ./dev.sh restart so it loads the new snapshot."
}

start_stack() {
  local started=0 pair gw_port console_port pid
  PY="$(python_bin)"
  ensure_env
  preflight
  write_control_launcher
  discover

  if [[ -z "$CONTROL_PORT" ]]; then
    pair="$(pick_free_pair 8000 8001 8010 8011)" || {
      echo "Control ports 8000/8001 and 8010/8011 are already in use." >&2
      exit 1
    }
    CONTROL_PORT="${pair%% *}"
    PRIVATE_PORT="${pair##* }"
    echo "Starting control on ${CONTROL_PORT} (private ${PRIVATE_PORT})..."
    IH_BIND_HOST=127.0.0.1 IH_PUBLIC_PORT="$CONTROL_PORT" IH_PRIVATE_PORT="$PRIVATE_PORT" \
      launch control "$LOGS/control.log" "$PY" "$DEV/run_control.py" >/dev/null
    if ! wait_http "http://127.0.0.1:${CONTROL_PORT}/healthz" 60; then
      echo "Control did not become healthy. Last log lines:" >&2
      tail -n 40 "$LOGS/control.log" >&2 || true
      exit 1
    fi
    started=1
  else
    echo "Control is already running on ${CONTROL_PORT}."
  fi

  if [[ -z "$GATEWAY_PORT" ]]; then
    gw_port="$(pick_free_port 8080 8082)" || {
      echo "Gateway ports 8080 and 8082 are already in use." >&2
      exit 1
    }
    GATEWAY_PORT="$gw_port"
    export_snapshot
    echo "Starting gateway on ${GATEWAY_PORT}..."
    launch gateway "$LOGS/gateway.log" \
      env \
      IH_MASTER_KEY_FILE="$IH_MASTER_KEY_FILE" \
      IH_SNAPSHOT_DEV=1 \
      IH_SNAPSHOT_PATH="$DEV/snapshot.json" \
      IH_BIND="127.0.0.1:${GATEWAY_PORT}" \
      IH_ADMIN_BIND="127.0.0.1:$((GATEWAY_PORT + 1))" \
      IH_DATABASE_URL="$IH_DATABASE_URL" \
      IH_REDIS_URL="${IH_REDIS_URL:-}" \
      cargo run -p ih-gateway >/dev/null
    if ! wait_http "http://127.0.0.1:${GATEWAY_PORT}/healthz" 90; then
      echo "Gateway did not become healthy. Last log lines:" >&2
      tail -n 40 "$LOGS/gateway.log" >&2 || true
      exit 1
    fi
    started=1
  else
    echo "Gateway is already running on ${GATEWAY_PORT}."
  fi

  if [[ -z "$CONSOLE_PORT" ]]; then
    console_port="$(pick_free_port 5173 5174 5175)" || {
      echo "Console ports 5173, 5174, and 5175 are already in use." >&2
      exit 1
    }
    CONSOLE_PORT="$console_port"
    if [[ ! -d "$ROOT/apps/console/node_modules" ]]; then
      echo "Installing console dependencies..."
      (cd "$ROOT/apps/console" && npm ci)
    fi
    write_vite_config "$CONSOLE_PORT" "$CONTROL_PORT"
    echo "Starting console on ${CONSOLE_PORT}..."
    launch console "$LOGS/console.log" \
      npm run dev --prefix "$ROOT/apps/console" -- --config "$DEV/console.vite.config.mjs" --host 127.0.0.1 \
      >/dev/null
    if ! wait_http "http://127.0.0.1:${CONSOLE_PORT}/" 60; then
      echo "Console did not become ready. Last log lines:" >&2
      tail -n 40 "$LOGS/console.log" >&2 || true
      exit 1
    fi
    started=1
  else
    echo "Console is already running on ${CONSOLE_PORT}."
  fi

  print_urls
  if [[ "$started" -eq 0 ]]; then
    echo "All three are already running. ./dev.sh stop shuts them down."
    return 0
  fi
  echo "Logs are in .dev/logs/. Ctrl+C stops what this command started."
  echo
  tail -n 20 -f "$LOGS/control.log" "$LOGS/gateway.log" "$LOGS/console.log" &
  local tail_pid=$!
  set +e
  local pid code=0
  for pid in "${STARTED_PIDS[@]}"; do
    wait "$pid" || code=1
  done
  set -e
  kill "$tail_pid" 2>/dev/null || true
  return "$code"
}

stop_stack() {
  discover
  local any=0 pid
  for pid in "$CONTROL_PID" "$GATEWAY_PID" "$CONSOLE_PID"; do
    if [[ -n "$pid" ]]; then
      stop_pid "$pid"
      any=1
    fi
  done
  if [[ "$any" -eq 0 ]]; then
    echo "Nothing from this stack is listening."
    return 0
  fi
  local i
  for ((i = 0; i < 30; i++)); do
    discover
    [[ -z "$CONTROL_PID$GATEWAY_PID$CONSOLE_PID" ]] && break
    sleep 0.2
  done
  discover
  for pid in "$CONTROL_PID" "$GATEWAY_PID" "$CONSOLE_PID"; do
    if [[ -n "$pid" ]]; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
  done
  rm -f "$DEV/control.pid" "$DEV/gateway.pid" "$DEV/console.pid"
  echo "Stopped control, gateway, and console."
}

cmd="${1:-start}"
case "$cmd" in
  start)
    trap cleanup EXIT INT TERM
    start_stack
    ;;
  status)
    PY="$(python_bin)"
    ensure_env
    discover
    if [[ -z "$CONTROL_PORT" || -z "$GATEWAY_PORT" || -z "$CONSOLE_PORT" ]]; then
      echo "Stack is not fully up." >&2
      [[ -n "$CONTROL_PORT" ]] && echo "Control   http://127.0.0.1:${CONTROL_PORT}/"
      [[ -n "$GATEWAY_PORT" ]] && echo "Gateway   http://127.0.0.1:${GATEWAY_PORT}/"
      [[ -n "$CONSOLE_PORT" ]] && echo "Console   http://127.0.0.1:${CONSOLE_PORT}/"
      exit 1
    fi
    print_urls
    ;;
  stop)
    stop_stack
    ;;
  restart)
    stop_stack
    trap cleanup EXIT INT TERM
    start_stack
    ;;
  *)
    usage
    exit 1
    ;;
esac
