#!/usr/bin/env python3
"""Phase 10 snapshot helper: dev snapshots, sealed blobs, and a reload publisher.

    # 1. a mode-0600 plaintext dev snapshot; prints the virtual key to send
    python3 deploy/phase10/snapshot_tool.py dev --out snap.json --upstream 127.0.0.1:9000

    # 2. the same document sealed the way the data plane reads it
    python3 deploy/phase10/snapshot_tool.py seal --master master.key \
        --snapshot snap.json --revision 2 --out rev2.bin

    # 3. a stub for ih-control's private GET /internal/snapshot that republishes
    #    on a timer, which is what the hot-reload harness drives
    python3 deploy/phase10/snapshot_tool.py publish --bind 192.168.1.5:9001 \
        --master master.key --snapshot snap.json --first-revision 2 --interval 5 \
        --count 6 --token T --state revision.txt

`dev` and `seal` need no third-party module. `seal` and `publish` need
`cryptography`; the harnesses pick services/control/.venv/bin/python for that.

The sealed wire format is crates/ih-core/src/envelope.rs: magic || major ||
minor || revision || nonce || AES-256-GCM, with the CEK derived by HKDF-SHA256
from the master key and the AAD being major || minor || revision.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import os
import struct
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ORG = "00000000-0000-0000-0000-000000000001"
TEAM = "00000000-0000-0000-0000-000000000002"
PROJECT = "00000000-0000-0000-0000-000000000003"
CREDENTIAL = "00000000-0000-0000-0000-000000000004"
DEPLOYMENT = "00000000-0000-0000-0000-000000000005"
KEY_SECRET = bytes([0x22]) * 32
MAGIC = 0x49485331


def virtual_key(index: int) -> str:
    key_id = index.to_bytes(16, "big")
    return (
        "ihk_test_"
        + base64.b32encode(key_id).decode().rstrip("=")
        + "_"
        + base64.b32encode(KEY_SECRET).decode().rstrip("=")
    )


def build_snapshot(args: argparse.Namespace) -> tuple[dict, str]:
    keys = []
    token = ""
    for index in range(args.keys):
        key_id = index.to_bytes(16, "big")
        if index == 0:
            token = virtual_key(index)
        keys.append(
            {
                "key_id_b64": base64.b64encode(key_id).decode(),
                "org_id": ORG,
                "team_id": TEAM,
                "project_id": PROJECT,
                "project_ids": [PROJECT],
                "prefix": "ihk_test_",
                "secret_hash_b64": base64.b64encode(hashlib.sha256(KEY_SECRET).digest()).decode(),
                "model_allowlist": None,
                "expires_at": None,
            }
        )
    prices = []
    if args.input_rate is not None or args.output_rate is not None:
        prices.append(
            {
                "provider": "openai_compatible",
                "provider_model": args.model,
                "capability": "text.chat",
                "input_micro_usd_per_mtok": args.input_rate,
                "output_micro_usd_per_mtok": args.output_rate,
                "cache_read_micro_usd_per_mtok": None,
                "cache_write_micro_usd_per_mtok": None,
            }
        )
    document = {
        "schema_major": 1,
        "schema_minor": 0,
        "revision": args.revision,
        "compiled_at": "2026-12-16T00:00:00Z",
        "organizations": [{"id": ORG, "request_body_retention": args.retention}],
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
                "base_url": f"http://{args.upstream}/v1",
                "server_name": args.upstream.split(":")[0],
                "pinned_addr": args.upstream,
                "secret": "phase10-upstream",
                "anthropic_version_default": "2023-06-01",
            }
        ],
        "deployments": [
            {
                "id": DEPLOYMENT,
                "org_id": ORG,
                "credential_id": CREDENTIAL,
                "provider_model": args.model,
                "capability": "text.chat",
                "family": "openai",
            }
        ],
        "routes": [
            {
                "project_id": PROJECT,
                "public_model": args.model,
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
                "rpm": args.rpm,
                "tpm": args.tpm,
                "max_concurrent": args.max_concurrent,
                "budget_day_micro_usd": args.budget_day,
                "budget_month_micro_usd": None,
            }
        ],
        "prices": prices,
    }
    return document, token


def load_master(path: str) -> bytes:
    raw = base64.b64decode(Path(path).read_text(encoding="utf-8").strip())
    if len(raw) != 32:
        raise SystemExit(f"{path} is not a 32-byte base64 master key")
    return raw


def seal(master: bytes, revision: int, plain: bytes, nonce: bytes) -> bytes:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    from cryptography.hazmat.primitives.hashes import SHA256
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF

    cek = HKDF(
        algorithm=SHA256(), length=32, salt=b"ih-snapshot-v1", info=b"snapshot-cek-v1"
    ).derive(master)
    aad = struct.pack(">HHQ", 1, 0, revision)
    body = AESGCM(cek).encrypt(nonce, plain, aad)
    return struct.pack(">IHHQ", MAGIC, 1, 0, revision) + nonce + body


def document_at(path: str, revision: int) -> bytes:
    document = json.loads(Path(path).read_text(encoding="utf-8"))
    document["revision"] = revision
    return (json.dumps(document) + "\n").encode("utf-8")


class Publisher:
    def __init__(self, args: argparse.Namespace) -> None:
        self.master = load_master(args.master)
        self.snapshot = args.snapshot
        self.revision = args.first_revision
        self.state = args.state
        self.lock = threading.Lock()
        self.blob = self.seal_current()

    def seal_current(self) -> bytes:
        plain = document_at(self.snapshot, self.revision)
        return seal(self.master, self.revision, plain, os.urandom(12))

    def write_state(self) -> None:
        if not self.state:
            return
        tmp = f"{self.state}.tmp"
        Path(tmp).write_text(f"{self.revision}\n", encoding="utf-8")
        os.replace(tmp, self.state)

    def current(self) -> bytes:
        with self.lock:
            return self.blob

    def bump(self) -> int:
        with self.lock:
            self.revision += 1
            self.blob = self.seal_current()
            revision = self.revision
        self.write_state()
        return revision


def serve_publish(args: argparse.Namespace) -> int:
    publisher = Publisher(args)
    publisher.write_state()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.0"

        def log_message(self, *_args: object) -> None:
            return

        def do_GET(self) -> None:  # noqa: N802
            if self.path != "/internal/snapshot":
                self.send_error(404)
                return
            header = self.headers.get("authorization") or ""
            presented = header[7:].strip() if header.lower().startswith("bearer ") else ""
            if not hmac.compare_digest(presented, args.token):
                self.send_error(401)
                return
            blob = publisher.current()
            self.send_response(200)
            self.send_header("content-type", "application/octet-stream")
            self.send_header("content-length", str(len(blob)))
            self.end_headers()
            self.wfile.write(blob)

    host, port = args.bind.rsplit(":", 1)
    server = ThreadingHTTPServer((host, int(port)), Handler)
    print(f"listening on {server.server_address[0]}:{server.server_address[1]}", flush=True)
    print(f"revision {publisher.revision}", flush=True)

    def bump_loop() -> None:
        for _ in range(args.count):
            time.sleep(args.interval)
            print(f"revision {publisher.bump()}", flush=True)

    if args.count > 0:
        threading.Thread(target=bump_loop, daemon=True).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    dev = sub.add_parser("dev", help="write a mode-0600 plaintext dev snapshot")
    dev.add_argument("--out", required=True)
    dev.add_argument("--upstream", required=True, help="host:port of the scripted upstream")
    dev.add_argument("--revision", type=int, default=1)
    dev.add_argument("--keys", type=int, default=4)
    dev.add_argument("--model", default="fixture-model")
    dev.add_argument("--retention", default="off", choices=["off", "redacted"])
    dev.add_argument("--rpm", type=int, default=100_000_000)
    dev.add_argument("--tpm", type=int, default=100_000_000)
    dev.add_argument("--max-concurrent", type=int, default=None)
    dev.add_argument("--budget-day", type=int, default=None)
    dev.add_argument("--input-rate", type=int, default=None)
    dev.add_argument("--output-rate", type=int, default=None)

    seal_cmd = sub.add_parser("seal", help="seal a snapshot document at a revision")
    seal_cmd.add_argument("--master", required=True)
    seal_cmd.add_argument("--snapshot", required=True)
    seal_cmd.add_argument("--revision", type=int, required=True)
    seal_cmd.add_argument("--out", required=True)

    pub = sub.add_parser("publish", help="serve GET /internal/snapshot, republishing on a timer")
    pub.add_argument("--bind", required=True, help="host:port; must not be loopback 127.0.0.1")
    pub.add_argument("--master", required=True)
    pub.add_argument("--snapshot", required=True)
    pub.add_argument("--first-revision", type=int, required=True)
    pub.add_argument("--interval", type=float, default=5.0)
    pub.add_argument("--count", type=int, default=0, help="number of republishes after the first")
    pub.add_argument("--token", required=True)
    pub.add_argument("--state", default="")

    args = parser.parse_args()
    if args.command == "dev":
        document, token = build_snapshot(args)
        path = Path(args.out)
        path.write_text(json.dumps(document) + "\n", encoding="utf-8")
        os.chmod(path, 0o600)
        print(token)
        return 0
    if args.command == "seal":
        blob = seal(
            load_master(args.master),
            args.revision,
            document_at(args.snapshot, args.revision),
            os.urandom(12),
        )
        Path(args.out).write_bytes(blob)
        print(f"{len(blob)} bytes at revision {args.revision}")
        return 0
    return serve_publish(args)


if __name__ == "__main__":
    raise SystemExit(main())
