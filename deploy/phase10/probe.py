#!/usr/bin/env python3
"""Phase 10 probe client. Raw sockets, no SDK, so a refusal is distinguishable.

    # N non-stream chat requests; prints one JSON line
    python3 deploy/phase10/probe.py chat --target 127.0.0.1:9000 --token T --count 20

    # the same, paced so a lease of N per 200 ms tick is never the limiter
    python3 deploy/phase10/probe.py chat --target 127.0.0.1:9000 --token T \
        --count 300 --delay-ms 40

    # one streaming request held open; prints "first-byte" as soon as it lands,
    # then a JSON line when the stream ends
    python3 deploy/phase10/probe.py stream --target 127.0.0.1:9000 --token T \
        --timeout 90 --out stream.json

    # is the public port still accepting?
    python3 deploy/phase10/probe.py connect --target 127.0.0.1:9000

Exit status is 0 whenever the probe itself ran; the JSON says what happened.
"""

from __future__ import annotations

import argparse
import json
import socket
import sys
import time
from pathlib import Path


def parse_target(value: str) -> tuple[str, int]:
    host, port = value.rsplit(":", 1)
    return host, int(port)


def chat_request(host: str, token: str, prompt: str, stream: bool) -> bytes:
    body = json.dumps(
        {
            "model": "fixture-model",
            "stream": stream,
            "messages": [{"role": "user", "content": prompt}],
        }
    ).encode()
    head = (
        "POST /v1/chat/completions HTTP/1.1\r\n"
        f"Host: {host}\r\n"
        "Content-Type: application/json\r\n"
        f"Content-Length: {len(body)}\r\n"
        f"Authorization: Bearer {token}\r\n"
        "Connection: close\r\n\r\n"
    ).encode()
    return head + body


def read_response(sock: socket.socket, timeout: float) -> tuple[int, bytes, float]:
    sock.settimeout(timeout)
    started = time.monotonic()
    buf = b""
    status = 0
    header_end = -1
    while True:
        chunk = sock.recv(65536)
        if not chunk:
            break
        buf += chunk
        if header_end < 0:
            index = buf.find(b"\r\n\r\n")
            if index >= 0:
                header_end = index + 4
                first = buf[: index].split(b"\r\n", 1)[0].split()
                if len(first) > 1:
                    status = int(first[1])
        if header_end >= 0 and b"0\r\n\r\n" in buf[header_end:]:
            break
    return status, buf, time.monotonic() - started


def do_chat(args: argparse.Namespace) -> int:
    host, port = parse_target(args.target)
    counts: dict[str, int] = {}
    denied_codes: dict[str, int] = {}
    errors = 0
    for index in range(args.count):
        if index and args.delay_ms > 0:
            time.sleep(args.delay_ms / 1000.0)
        try:
            sock = socket.create_connection((host, port), timeout=args.timeout)
        except OSError:
            errors += 1
            continue
        try:
            sock.sendall(chat_request(host, args.token, args.prompt, False))
            status, body, _ = read_response(sock, args.timeout)
        except OSError:
            errors += 1
            continue
        finally:
            sock.close()
        key = str(status)
        counts[key] = counts.get(key, 0) + 1
        if status == 429:
            code = ""
            marker = b'"code":"'
            index = body.find(marker)
            if index >= 0:
                code = body[index + len(marker) :].split(b'"', 1)[0].decode("utf-8", "replace")
            denied_codes[code] = denied_codes.get(code, 0) + 1
    ok = counts.get("200", 0)
    report = {
        "sent": args.count,
        "ok": ok,
        "statuses": counts,
        "denied_codes": denied_codes,
        "transport_errors": errors,
    }
    print(json.dumps(report))
    return 0


def do_stream(args: argparse.Namespace) -> int:
    host, port = parse_target(args.target)
    started = time.monotonic()
    report: dict[str, object] = {
        "status": 0,
        "first_byte_s": None,
        "total_s": None,
        "completed": False,
        "bytes": 0,
        "error": "",
    }
    try:
        sock = socket.create_connection((host, port), timeout=args.timeout)
    except OSError as err:
        report["error"] = f"connect: {err}"
        _emit(report, args.out)
        return 0
    try:
        sock.sendall(chat_request(host, args.token, args.prompt, True))
        sock.settimeout(args.timeout)
        buf = b""
        first_byte = None
        status = 0
        while True:
            chunk = sock.recv(65536)
            if not chunk:
                break
            buf += chunk
            if first_byte is None:
                first_byte = time.monotonic() - started
                print("first-byte", flush=True)
            if status == 0:
                index = buf.find(b"\r\n\r\n")
                if index >= 0:
                    first = buf[:index].split(b"\r\n", 1)[0].split()
                    if len(first) > 1:
                        status = int(first[1])
            if b"0\r\n\r\n" in buf:
                break
        report["status"] = status
        report["first_byte_s"] = first_byte
        report["total_s"] = time.monotonic() - started
        report["bytes"] = len(buf)
        report["completed"] = b"0\r\n\r\n" in buf
    except OSError as err:
        report["error"] = f"read: {err}"
        report["total_s"] = time.monotonic() - started
    finally:
        sock.close()
    _emit(report, args.out)
    return 0


def _emit(report: dict[str, object], out: str) -> None:
    line = json.dumps(report)
    if out:
        Path(out).write_text(line + "\n", encoding="utf-8")
    print(line, flush=True)


def do_connect(args: argparse.Namespace) -> int:
    host, port = parse_target(args.target)
    started = time.monotonic()
    try:
        sock = socket.create_connection((host, port), timeout=args.timeout)
    except ConnectionRefusedError:
        print(json.dumps({"result": "refused", "seconds": time.monotonic() - started}))
        return 0
    except OSError as err:
        print(json.dumps({"result": f"error: {err}", "seconds": time.monotonic() - started}))
        return 0
    sock.close()
    print(json.dumps({"result": "connected", "seconds": time.monotonic() - started}))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    chat = sub.add_parser("chat")
    chat.add_argument("--target", required=True)
    chat.add_argument("--token", required=True)
    chat.add_argument("--count", type=int, default=1)
    chat.add_argument("--prompt", default="phase10 probe")
    chat.add_argument("--timeout", type=float, default=30.0)
    chat.add_argument("--delay-ms", type=float, default=0.0)

    stream = sub.add_parser("stream")
    stream.add_argument("--target", required=True)
    stream.add_argument("--token", required=True)
    stream.add_argument("--prompt", default="phase10 stream probe")
    stream.add_argument("--timeout", type=float, default=90.0)
    stream.add_argument("--out", default="")

    connect = sub.add_parser("connect")
    connect.add_argument("--target", required=True)
    connect.add_argument("--timeout", type=float, default=5.0)

    args = parser.parse_args()
    if args.command == "chat":
        return do_chat(args)
    if args.command == "stream":
        return do_stream(args)
    return do_connect(args)


if __name__ == "__main__":
    raise SystemExit(main())
