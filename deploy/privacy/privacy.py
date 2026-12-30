#!/usr/bin/env python3
"""Phase 9 privacy check.

Boots ih-mock, ih-gateway, a stub object store, and a stub OTLP collector
against a real Postgres, then asserts what leaves the process: metadata rows,
sealed bodies, log lines, and spans.

    IH_PRIVACY_DATABASE_URL=postgresql+psycopg://ih:ih@127.0.0.1:5432/ih_privacy \
        python3 deploy/privacy/privacy.py
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from sqlalchemy import create_engine, text

ROOT = Path(__file__).resolve().parents[2]
PROMPT = "privacy probe sk-abcdefghijklmnopqrstuvwx end"
ORG = "00000000-0000-0000-0000-000000000001"
TEAM = "00000000-0000-0000-0000-000000000002"
PROJECT = "00000000-0000-0000-0000-000000000003"
CREDENTIAL = "00000000-0000-0000-0000-000000000004"
DEPLOYMENT = "00000000-0000-0000-0000-000000000005"
SECRET = bytes([0x22]) * 32
FORBIDDEN = ("authorization", "x-api-key", "cookie", "ih_session", "IH_INTERNAL_TOKEN")


def fail(message: str) -> None:
    print(f"FAIL: {message}", file=sys.stderr)
    raise SystemExit(1)


def check(condition: bool, message: str) -> None:
    if not condition:
        fail(message)
    print(f"ok: {message}")


class Recorder:
    """Stands in for MinIO and an OTLP collector."""

    def __init__(self) -> None:
        self.puts: list[tuple[str, bytes]] = []
        self.spans: list[bytes] = []
        recorder = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args: object) -> None:
                return

            def do_PUT(self) -> None:  # noqa: N802
                length = int(self.headers.get("content-length", "0"))
                recorder.puts.append((self.path, self.rfile.read(length)))
                self.send_response(200)
                self.send_header("content-length", "0")
                self.end_headers()

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("content-length", "0"))
                recorder.spans.append(self.rfile.read(length))
                self.send_response(200)
                self.send_header("content-length", "0")
                self.end_headers()

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addr = f"127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.server.shutdown()


def snapshot(path: Path, upstream: str, retention: str) -> str:
    keys = []
    token = ""
    for index in range(4):
        key_id = index.to_bytes(16, "big")
        encoded = (
            "ihk_test_"
            + base64.b32encode(key_id).decode().rstrip("=")
            + "_"
            + base64.b32encode(SECRET).decode().rstrip("=")
        )
        if index == 0:
            token = encoded
        keys.append(
            {
                "key_id_b64": base64.b64encode(key_id).decode(),
                "org_id": ORG,
                "team_id": TEAM,
                "project_id": PROJECT,
                "project_ids": [PROJECT],
                "prefix": "ihk_test_",
                "secret_hash_b64": base64.b64encode(hashlib.sha256(SECRET).digest()).decode(),
                "model_allowlist": None,
                "expires_at": None,
            }
        )
    document = {
        "schema_major": 1,
        "schema_minor": 0,
        "revision": 1,
        "compiled_at": "2026-12-16T00:00:00Z",
        "organizations": [{"id": ORG, "request_body_retention": retention}],
        "teams": [{"id": TEAM, "org_id": ORG}],
        "projects": [
            {
                "id": PROJECT,
                "org_id": ORG,
                "team_id": TEAM,
                "environment": "development",
                "ip_allowlist": [],
            }
        ],
        "keys": keys,
        "credentials": [
            {
                "id": CREDENTIAL,
                "org_id": ORG,
                "provider": "openai_compatible",
                "base_url": f"http://{upstream}/v1",
                "server_name": "127.0.0.1",
                "pinned_addr": upstream,
                "secret": "ci-upstream",
                "anthropic_version_default": "2023-06-01",
            }
        ],
        "deployments": [
            {
                "id": DEPLOYMENT,
                "org_id": ORG,
                "credential_id": CREDENTIAL,
                "provider_model": "fixture-model",
                "capability": "text.chat",
                "family": "openai",
            }
        ],
        "routes": [
            {
                "project_id": PROJECT,
                "public_model": "fixture-model",
                "capability": "text.chat",
                "strategy": "priority",
                "max_attempts": 1,
                "per_try_timeout_ms": 30000,
                "total_timeout_ms": 60000,
                "targets": [{"position": 0, "deployment_id": DEPLOYMENT, "weight": 1}],
            }
        ],
        "limits": [
            {
                "scope_type": "org",
                "scope_id": ORG,
                "rpm": 100000000,
                "tpm": 100000000,
                "max_concurrent": None,
                "budget_day_micro_usd": None,
                "budget_month_micro_usd": None,
            }
        ],
        "prices": [],
    }
    path.write_text(json.dumps(document) + "\n", encoding="utf-8")
    os.chmod(path, 0o600)
    return token


def wait_for_line(path: Path, needle: str, process: subprocess.Popen[bytes]) -> str:
    for _ in range(200):
        if path.exists():
            text_value = path.read_text(encoding="utf-8", errors="replace")
            if needle in text_value:
                return text_value
        if process.poll() is not None:
            fail(f"process exited early:\n{path.read_text(encoding='utf-8', errors='replace')}")
        time.sleep(0.1)
    fail(f"timed out waiting for {needle!r}")


def open_body(blob: bytes, master: bytes) -> bytes:
    cek = HKDF(
        algorithm=SHA256(), length=32, salt=b"ih-snapshot-v1", info=b"snapshot-cek-v1"
    ).derive(master)
    _magic, major, minor, revision = struct.unpack(">IHHQ", blob[:16])
    return AESGCM(cek).decrypt(blob[16:28], blob[28:], struct.pack(">HHQ", major, minor, revision))


class Gateway:
    def __init__(self, env: dict[str, str], log: Path) -> None:
        self.log = log
        self.process = subprocess.Popen(
            [str(ROOT / "target/release/ih-gateway")],
            env={**os.environ, **env},
            stdout=log.open("wb"),
            stderr=subprocess.STDOUT,
        )
        text_value = wait_for_line(log, "listening on", self.process)
        line = next(item for item in text_value.splitlines() if "listening on" in item)
        self.public = line.split("listening on ")[1].split(" admin ")[0]
        self.admin = line.split(" admin ")[1].split()[0]
        for _ in range(100):
            try:
                urllib.request.urlopen(f"http://{self.admin}/readyz", timeout=1).read()
                return
            except (urllib.error.URLError, socket.timeout):
                time.sleep(0.1)
        fail("gateway never became ready")

    def send(self, token: str, count: int) -> None:
        body = json.dumps(
            {"model": "fixture-model", "messages": [{"role": "user", "content": PROMPT}]}
        ).encode()
        for _ in range(count):
            request = urllib.request.Request(
                f"http://{self.public}/v1/chat/completions",
                data=body,
                method="POST",
                headers={"content-type": "application/json", "authorization": f"Bearer {token}"},
            )
            with urllib.request.urlopen(request, timeout=30) as response:
                response.read()

    def metric(self, name: str) -> int:
        with urllib.request.urlopen(f"http://{self.admin}/metrics", timeout=5) as response:
            for line in response.read().decode().splitlines():
                if line.startswith(f"{name} "):
                    return int(line.split()[1])
        return 0

    def logs(self) -> str:
        return self.log.read_text(encoding="utf-8", errors="replace")

    def close(self) -> None:
        self.process.terminate()
        try:
            self.process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.process.kill()


def wait_until(predicate, message: str, timeout: float = 30.0, on_timeout=None) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return
        time.sleep(0.2)
    if on_timeout is not None:
        on_timeout()
    fail(message)


def main() -> int:
    database_url = os.environ.get("IH_PRIVACY_DATABASE_URL")
    if not database_url:
        fail("IH_PRIVACY_DATABASE_URL is required")
    from ih_control.db.migrate import upgrade

    upgrade(database_url)
    engine = create_engine(database_url)
    tmpdir = Path(tempfile.mkdtemp())
    master_path = tmpdir / "master.key"
    master_path.write_text(base64.b64encode(bytes(range(32))).decode() + "\n", encoding="utf-8")
    os.chmod(master_path, 0o600)
    master = bytes(range(32))

    recorder = Recorder()
    mock_log = tmpdir / "mock.log"
    mock = subprocess.Popen(
        [
            str(ROOT / "target/release/ih-mock"),
            "--bind",
            "127.0.0.1:0",
            "--body-file",
            str(ROOT / "contracts/fixtures/openai/chat_non_stream.json"),
        ],
        stdout=mock_log.open("wb"),
        stderr=subprocess.STDOUT,
    )
    upstream = wait_for_line(mock_log, "listening on", mock).split("listening on ")[1].split()[0]

    def reset() -> None:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "truncate table request_metadata, usage_events, usage_events_staging, "
                    "usage_request_ids restart identity cascade"
                )
            )
        recorder.puts.clear()
        recorder.spans.clear()

    def run(retention: str, *, storage: bool, database: str | None, requests: int):
        reset()
        token = snapshot(tmpdir / "snapshot.json", upstream, retention)
        env = {
            "IH_MASTER_KEY_FILE": str(master_path),
            "IH_BIND": "127.0.0.1:0",
            "IH_ADMIN_BIND": "127.0.0.1:0",
            "IH_REPLICA_COUNT": "1",
            "IH_SNAPSHOT_DEV": "1",
            "IH_SNAPSHOT_PATH": str(tmpdir / "snapshot.json"),
            "IH_OTEL_ENDPOINT": f"http://{recorder.addr}",
        }
        if database:
            env["IH_DATABASE_URL"] = database
        if storage:
            env.update(
                {
                    "IH_OBJECT_STORE_URL": f"http://{recorder.addr}",
                    "IH_OBJECT_STORE_BUCKET": "ih-bodies",
                    "IH_OBJECT_STORE_ACCESS_KEY": "AKIAEXAMPLE",
                    "IH_OBJECT_STORE_SECRET_KEY": "secret",
                }
            )
        gateway = Gateway(env, tmpdir / f"gateway-{retention}-{storage}.log")
        gateway.send(token, requests)
        return gateway, token

    try:
        # Default: an org that never opted in. Storage is configured, so the
        # org column is the only thing keeping a body off the wire.
        gateway, token = run("off", storage=True, database=database_url, requests=100)
        wait_until(
            lambda: scalar(engine, "select count(*) from request_metadata") == 100,
            "100 metadata rows were not written",
            on_timeout=lambda: print(
                f"rows={scalar(engine, 'select count(*) from request_metadata')} "
                f"usage={scalar(engine, 'select count(*) from usage_events')} "
                f"spill={gateway.metric('ih_usage_spill_total')} "
                f"missing={gateway.metric('ih_partition_missing')} "
                f"dropped={gateway.metric('ih_usage_dropped_total')}\n"
                f"{gateway.logs()[-3000:]}"
            ),
        )
        keyed = "select count(*) from request_metadata where body_object_key is not null"
        check(scalar(engine, keyed) == 0, "no metadata row carries a body_object_key by default")
        check(not recorder.puts, "the bucket stays empty by default")
        check(PROMPT not in gateway.logs(), "the gateway log does not carry the prompt")
        check(gateway.metric("ih_usage_dropped_total") == 0, "no usage row was dropped")
        check(
            gateway.metric("ih_request_metadata_dropped_total") == 0,
            "no metadata row was dropped",
        )
        check(len(recorder.spans) > 0, "spans were exported")
        exported = b"".join(recorder.spans).decode("utf-8", "replace")
        check(PROMPT not in exported, "no span carries the prompt")
        check(token not in exported, "no span carries the virtual key")
        for word in FORBIDDEN:
            check(word not in exported, f"no span carries {word}")
            check(word not in gateway.logs(), f"no log line carries {word}")
        gateway.close()

        # Opted in, storage unconfigured: retention is effectively off.
        gateway, _ = run("redacted", storage=False, database=database_url, requests=20)
        wait_until(
            lambda: scalar(engine, "select count(*) from request_metadata") == 20,
            "20 metadata rows were not written",
        )
        check(not recorder.puts, "no body is uploaded without an object store")
        check(gateway.metric("ih_body_dropped_total") == 0, "no body was queued")
        gateway.close()

        # Opted in with storage: the body is sealed before it leaves.
        gateway, token = run("redacted", storage=True, database=database_url, requests=5)
        wait_until(lambda: len(recorder.puts) == 5, "5 bodies were not uploaded")
        wait_until(lambda: scalar(engine, keyed) == 5, "body_object_key was not set")
        for path, payload in recorder.puts:
            check(path.startswith("/ih-bodies/bodies/"), "the object key is prefixed")
            check(PROMPT.encode() not in payload, "the object on the wire is not plaintext")
            check(token.encode() not in payload, "the object on the wire has no virtual key")
            opened = open_body(payload, master)
            check(PROMPT.encode() not in opened, "the decrypted object has no prompt text")
            check(b"[redacted]" in opened, "the decrypted object marks the secret")
            check(token.encode() not in opened, "the decrypted object has no virtual key")
        gateway.close()

        # Postgres unavailable: rows spill in memory, sealed.
        dead = "postgresql://ih:ih@127.0.0.1:1/ih"
        gateway, _ = run("redacted", storage=True, database=dead, requests=10)
        wait_until(
            lambda: gateway.metric("ih_request_metadata_spill_total") > 0, "nothing spilled"
        )
        check(PROMPT not in gateway.logs(), "the spill path does not log the prompt")
        check(gateway.process.poll() is None, "the gateway survives an unavailable database")
        gateway.close()
    finally:
        mock.terminate()
        recorder.close()
        engine.dispose()

    print("privacy check passed")
    return 0


def scalar(engine, statement: str) -> int:
    with engine.connect() as connection:
        return int(connection.execute(text(statement)).scalar_one())


if __name__ == "__main__":
    raise SystemExit(main())
