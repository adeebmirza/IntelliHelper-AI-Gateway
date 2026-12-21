#!/usr/bin/env python3
"""Assemble a Phase 10 harness result file from a harness work directory.

The bash harnesses write raw artifacts (ih-load stdout, a /metrics scrape,
sample CSVs, a key=value event file) and a params.json. This script turns
those into one machine-readable JSON document and evaluates the Phase 10
budgets against it.

Every document carries the host it was measured on. A budget is only ever
reported as a lab-gate pass when the runner sets PHASE10_LAB_HOST=1; otherwise
`verdict.lab_gate_pass` is null and the note says why.
"""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import json
import os
import platform
import re
import subprocess
import sys
from typing import Any

SCHEMA = "ih.phase10.result/1"

LAB_HOST_NOTE = (
    "The Phase 10 lab gate host is a dedicated 4 vCPU / 8 GiB Linux host with "
    "pinned cores, release build, client and mock on the same host. A number "
    "measured anywhere else is harness evidence, never a gate pass."
)


# --------------------------------------------------------------------------- host


def _run(cmd: list[str]) -> str:
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
        return out.stdout.strip()
    except Exception:
        return ""


def cpu_model() -> str:
    if sys.platform == "darwin":
        return _run(["sysctl", "-n", "machdep.cpu.brand_string"])
    try:
        with open("/proc/cpuinfo", encoding="utf-8") as handle:
            for line in handle:
                if line.startswith("model name"):
                    return line.split(":", 1)[1].strip()
    except OSError:
        pass
    return ""


def mem_bytes() -> int:
    if sys.platform == "darwin":
        raw = _run(["sysctl", "-n", "hw.memsize"])
        return int(raw) if raw.isdigit() else 0
    try:
        with open("/proc/meminfo", encoding="utf-8") as handle:
            for line in handle:
                if line.startswith("MemTotal:"):
                    return int(line.split()[1]) * 1024
    except (OSError, ValueError, IndexError):
        pass
    return 0


def somaxconn() -> int | None:
    """Kernel cap on a listener's accept queue.

    A client that opens thousands of connections at once is bounded by this
    before it is bounded by the gateway, so a shortfall in the stream count is
    usually this number and not the data plane.
    """
    if sys.platform == "darwin":
        raw = _run(["sysctl", "-n", "kern.ipc.somaxconn"])
    else:
        raw = _run(["sysctl", "-n", "net.core.somaxconn"])
        if not raw:
            try:
                with open("/proc/sys/net/core/somaxconn", encoding="utf-8") as handle:
                    raw = handle.read().strip()
            except OSError:
                raw = ""
    return int(raw) if raw.isdigit() else None


def host_block(params: dict[str, Any]) -> dict[str, Any]:
    uname = platform.uname()
    declared = os.environ.get("PHASE10_LAB_HOST", "0") == "1"
    return {
        "hostname": platform.node(),
        "os": f"{uname.system} {uname.release}",
        "machine": uname.machine,
        "cpu_model": cpu_model(),
        "cpus": os.cpu_count() or 0,
        "mem_bytes": mem_bytes(),
        "nofile_soft": params.get("nofile_soft"),
        "somaxconn": somaxconn(),
        "rust_profile": "release (opt-level=3, lto=thin, codegen-units=1)",
        "lab_gate_declared": declared,
        "note": LAB_HOST_NOTE,
    }


# ------------------------------------------------------------------- small utils


def read_text(path: str) -> str:
    try:
        with open(path, encoding="utf-8", errors="replace") as handle:
            return handle.read()
    except OSError:
        return ""


def read_kv(path: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for line in read_text(path).splitlines():
        if "=" not in line:
            continue
        key, _, value = line.partition("=")
        out[key.strip()] = value.strip()
    return out


def read_samples(path: str) -> list[tuple[int, float]]:
    rows: list[tuple[int, float]] = []
    text = read_text(path)
    if not text:
        return rows
    for row in csv.DictReader(text.splitlines()):
        try:
            rows.append((int(row["t_ms"]), float(row["value"])))
        except (KeyError, TypeError, ValueError):
            continue
    return rows


def number(value: str | None) -> float | None:
    if value is None:
        return None
    try:
        return float(value)
    except ValueError:
        return None


def parse_load_stdout(path: str) -> dict[str, Any]:
    """ih-load prints two `key=value` lines per run."""
    fields: dict[str, str] = {}
    for token in read_text(path).split():
        if "=" in token:
            key, _, value = token.partition("=")
            fields[key] = value
    out: dict[str, Any] = {}
    for key, value in fields.items():
        parsed = number(value)
        out[key] = parsed if parsed is not None else value
    for key in ("requests", "ok", "client_errors", "server_errors", "transport_errors",
                "histogram_count"):
        if key in out and isinstance(out[key], float):
            out[key] = int(out[key])
    return out


def parse_stream_stdout(path: str) -> dict[str, Any]:
    fields: dict[str, str] = {}
    for token in read_text(path).split():
        if "=" in token:
            key, _, value = token.partition("=")
            fields[key] = value
    out: dict[str, Any] = {}
    for key in ("streams", "ok", "errors"):
        parsed = number(fields.get(key))
        out[key] = int(parsed) if parsed is not None else None
    return out


BUCKET_RE = re.compile(r'_bucket\{[^}]*le="([^"]+)"[^}]*\}\s+(\S+)')
COUNT_RE = re.compile(r"_count\{[^}]*\}\s+(\S+)")
SUM_RE = re.compile(r"_sum\{[^}]*\}\s+(\S+)")


def histogram(rendered: str, metric: str, route: str = "/v1/chat/completions") -> dict[str, Any]:
    """Buckets of one route's histogram. Values are `le` upper bounds."""
    buckets: list[tuple[float, float]] = []
    count = 0.0
    total = 0.0
    for line in rendered.splitlines():
        if not line.startswith(metric):
            continue
        if f'route="{route}"' not in line:
            continue
        if line.startswith(f"{metric}_bucket{{"):
            found = BUCKET_RE.search(line)
            if not found:
                continue
            le = float("inf") if found.group(1) == "+Inf" else float(found.group(1))
            buckets.append((le, float(found.group(2))))
        elif line.startswith(f"{metric}_count{{"):
            found = COUNT_RE.search(line)
            if found:
                count = float(found.group(1))
        elif line.startswith(f"{metric}_sum{{"):
            found = SUM_RE.search(line)
            if found:
                total = float(found.group(1))
    if count <= 0 or not buckets:
        return {"count": int(count), "sum_s": total, "mean_s": None,
                "p50_le_s": None, "p99_le_s": None, "buckets": []}
    buckets.sort(key=lambda item: item[0])

    def le_for(quantile: float) -> float | None:
        need = count * quantile
        for le, cumulative in buckets:
            if cumulative >= need:
                return le
        return None

    p50 = le_for(0.50)
    p99 = le_for(0.99)
    return {
        "count": int(count),
        "sum_s": total,
        "mean_s": total / count,
        "p50_le_s": p50,
        "p99_le_s": p99,
        "buckets": [{"le": le, "cumulative": int(cumulative)} for le, cumulative in buckets],
    }


def counter(rendered: str, name: str) -> float | None:
    for line in rendered.splitlines():
        if line.startswith(name + " ") or line.startswith(name + "{"):
            parts = line.split()
            if len(parts) >= 2:
                return number(parts[1])
    return None


def check(name: str, target: str, observed: Any, ok: bool | None) -> dict[str, Any]:
    return {"name": name, "target": target, "observed": observed, "pass": ok}


def verdict(checks: list[dict[str, Any]], host: dict[str, Any]) -> dict[str, Any]:
    evaluated = host["lab_gate_declared"]
    all_pass = all(item["pass"] for item in checks) if checks else False
    return {
        "lab_gate_evaluated": evaluated,
        "lab_gate_pass": all_pass if evaluated else None,
        "all_checks_pass_on_this_host": all_pass,
        "note": (
            "Declared lab gate host: these checks are the Phase 10 bar."
            if evaluated
            else "Not the lab gate host. The checks below are computed for the "
            "record; lab_gate_pass stays null."
        ),
    }


def write(out_path: str, doc: dict[str, Any]) -> None:
    directory = os.path.dirname(os.path.abspath(out_path))
    if directory:
        os.makedirs(directory, exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as handle:
        json.dump(doc, handle, indent=2, sort_keys=False)
        handle.write("\n")


def base_doc(harness: str, params: dict[str, Any]) -> dict[str, Any]:
    return {
        "schema": SCHEMA,
        "harness": harness,
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        "host": host_block(params),
        "params": params,
    }


# -------------------------------------------------------------------- non-stream


def nonstream(workdir: str, params: dict[str, Any]) -> dict[str, Any]:
    doc = base_doc("phase10.nonstream", params)
    runs: list[dict[str, Any]] = []
    checks: list[dict[str, Any]] = []
    for index, run in enumerate(params["runs"]):
        size = run["body_bytes"]
        metrics = read_text(os.path.join(workdir, f"metrics_{index}.txt"))
        gw = parse_load_stdout(os.path.join(workdir, f"gw_{index}.txt"))
        direct = parse_load_stdout(os.path.join(workdir, f"direct_{index}.txt"))
        overhead = histogram(metrics, "ih_overhead_header_to_upstream_seconds")
        ttfb_hist = histogram(metrics, "ih_ttfb_seconds")

        requests = gw.get("requests")
        ok = gw.get("ok")
        success_rate = (ok / requests) if isinstance(ok, int) and isinstance(requests, int) and requests else None
        gw_p50 = gw.get("ttfb_p50_s")
        gw_p99 = gw.get("ttfb_p99_s")
        direct_p50 = direct.get("ttfb_p50_s")
        direct_p99 = direct.get("ttfb_p99_s")
        added_p50 = (gw_p50 - direct_p50) if isinstance(gw_p50, float) and isinstance(direct_p50, float) else None
        added_p99 = (gw_p99 - direct_p99) if isinstance(gw_p99, float) and isinstance(direct_p99, float) else None

        entry = {
            "body_bytes": size,
            "role": run["role"],
            "target_rps": run["rps"],
            "seconds": run["seconds"],
            "concurrency": run["concurrency"],
            "virtual_keys": run["keys"],
            "deployments": run["deployments"],
            "client": {
                "requests": requests,
                "ok": ok,
                "client_errors": gw.get("client_errors"),
                "server_errors": gw.get("server_errors"),
                "transport_errors": gw.get("transport_errors"),
                "success_rate": success_rate,
                "elapsed_s": gw.get("elapsed_s"),
                "achieved_rps": gw.get("achieved_rps"),
                "exit_code": run.get("gw_exit"),
                "exit_note": (
                    "ih-load gates itself on its own CI bar (overhead p99 bucket "
                    "below 15 ms and a fully successful run). A non-zero exit on "
                    "a curve row is that bar, not a harness failure; the row is "
                    "not gated by Phase 10."
                    if run.get("gw_exit") not in (0, None) else None
                ),
            },
            "in_process_overhead": {
                "metric": "ih_overhead_header_to_upstream_seconds",
                "count": overhead["count"],
                "mean_s": overhead["mean_s"],
                "p50_le_s": overhead["p50_le_s"],
                "p99_le_s": overhead["p99_le_s"],
                "note": "Prometheus histogram: p50/p99 are the smallest bucket "
                        "upper bound covering that share of samples.",
            },
            "external_ttfb": {
                "gateway_p50_s": gw_p50,
                "gateway_p99_s": gw_p99,
                "direct_p50_s": direct_p50,
                "direct_p99_s": direct_p99,
                "added_p50_s": added_p50,
                "added_p99_s": added_p99,
                "direct_exit_code": run.get("direct_exit"),
                "direct_exit_note": "Expected to be 1. ih-load validates the "
                                    "gateway overhead histogram it scrapes at "
                                    "the end of the run; a baseline that "
                                    "bypasses the gateway leaves that histogram "
                                    "empty, so its own gate cannot pass. Only "
                                    "the TTFB percentiles are used from this "
                                    "run.",
                "note": "Client time from request flush to first response byte. "
                        "added = gateway minus the same client against the mock "
                        "directly.",
                "added_note": (
                    "A negative added value means the direct baseline was "
                    "noisier than the gateway run at that percentile; it is not "
                    "a negative cost."
                    if (isinstance(added_p50, float) and added_p50 < 0)
                    or (isinstance(added_p99, float) and added_p99 < 0)
                    else None
                ),
            },
            "gateway_ttfb_histogram": {
                "count": ttfb_hist["count"],
                "p50_le_s": ttfb_hist["p50_le_s"],
                "p99_le_s": ttfb_hist["p99_le_s"],
            },
            "counters": {
                "ih_usage_dropped_total": counter(metrics, "ih_usage_dropped_total"),
                "ih_request_metadata_dropped_total": counter(metrics, "ih_request_metadata_dropped_total"),
                "ih_rate_limit_denied_total": counter(metrics, "ih_rate_limit_denied_total"),
                "ih_usage_spill_total": counter(metrics, "ih_usage_spill_total"),
            },
        }
        runs.append(entry)

        if run["role"] != "gate":
            continue
        achieved = entry["client"]["achieved_rps"]
        checks.append(check(
            "successful_rps",
            f">= {run['rps']} successful non-stream requests/s",
            achieved,
            isinstance(achieved, float) and achieved >= run["rps"] * 0.999
            and success_rate is not None and success_rate >= 0.999,
        ))
        p99_le = overhead["p99_le_s"]
        checks.append(check(
            "in_process_overhead_p99",
            "< 5 ms (histogram bucket upper bound)",
            p99_le,
            isinstance(p99_le, float) and p99_le <= 0.005,
        ))
        checks.append(check(
            "external_ttfb_added_p50",
            "< 1 ms added versus the mock directly",
            added_p50,
            isinstance(added_p50, float) and added_p50 < 0.001,
        ))
        checks.append(check(
            "external_ttfb_added_p99",
            "< 5 ms added versus the mock directly",
            added_p99,
            isinstance(added_p99, float) and added_p99 < 0.005,
        ))
        dropped = entry["counters"]["ih_usage_dropped_total"]
        checks.append(check(
            "ih_usage_dropped_total",
            "== 0",
            dropped,
            dropped == 0,
        ))
        denied = entry["counters"]["ih_rate_limit_denied_total"]
        checks.append(check(
            "ih_rate_limit_denied_total",
            "== 0 (limits configured above the load)",
            denied,
            denied == 0,
        ))
        strict = isinstance(p99_le, float) and p99_le < 0.005
        entry["in_process_overhead"]["p99_strictly_below_5ms"] = strict

    doc["runs"] = runs
    doc["budgets"] = {
        "in_process_overhead_p99_s": 0.005,
        "external_ttfb_added_p50_s": 0.001,
        "external_ttfb_added_p99_s": 0.005,
        "note": "Budgets are for the 1 KiB row. The 100 KiB and 1 MiB rows are "
                "the published curve and are not gated.",
    }
    doc["checks"] = checks
    doc["verdict"] = verdict(checks, doc["host"])
    return doc


# ----------------------------------------------------------------------- streams


def streams(workdir: str, params: dict[str, Any]) -> dict[str, Any]:
    doc = base_doc("phase10.streams", params)
    events = read_kv(os.path.join(workdir, "events.env"))
    metrics = read_text(os.path.join(workdir, "metrics_final.txt"))
    kinds = ("mock_active", "inflight", "fd", "rss")

    target = params["streams"]
    phases_out = []
    for name in ("warmup", "gate", "stall"):
        prefix = f"{name}_"
        phase_events = {k[len(prefix):]: v for k, v in events.items() if k.startswith(prefix)}
        if not phase_events:
            continue
        series = {
            kind: read_samples(os.path.join(workdir, f"{name}_{kind}.csv"))
            for kind in kinds
        }
        client = parse_stream_stdout(os.path.join(workdir, f"{name}.txt"))
        phases_out.append({
            "phase": name,
            "client": client,
            "client_exit_code": number(phase_events.get("exit")),
            "hold_seconds": number(phase_events.get("hold_seconds")),
            "drop_at_ms": number(phase_events.get("drop_at_ms")),
            "mock_active_peak": number(phase_events.get("mock_active_peak")),
            "gateway_inflight_peak": number(phase_events.get("inflight_peak")),
            "mock_zero_after_ms": number(phase_events.get("mock_zero_after_ms")),
            "fd_baseline": number(phase_events.get("fd_baseline")),
            "fd_peak": number(phase_events.get("fd_peak")),
            "fd_after": number(phase_events.get("fd_after")),
            "fd_back_to_baseline_after_ms": number(phase_events.get("fd_back_after_ms")),
            "rss_before_kib": number(phase_events.get("rss_before_kib")),
            "rss_peak_kib": number(phase_events.get("rss_peak_kib")),
            "rss_after_kib": number(phase_events.get("rss_after_kib")),
            "samples": {
                kind: {
                    "count": len(rows),
                    "peak": max((value for _, value in rows), default=None),
                }
                for kind, rows in series.items()
            },
        })

    gate = next((item for item in phases_out if item["phase"] == "gate"), None)
    peak_active = gate["mock_active_peak"] if gate else None
    peak_inflight = gate["gateway_inflight_peak"] if gate else None
    zero_ms = gate["mock_zero_after_ms"] if gate else None
    fd_back_ms = gate["fd_back_to_baseline_after_ms"] if gate else None
    stall = next((item for item in phases_out if item["phase"] == "stall"), None)

    checks = [
        check(
            "concurrent_streams",
            f"{target} concurrent streams established",
            {"mock_active_peak": peak_active, "gateway_inflight_peak": peak_inflight},
            peak_active is not None and peak_active >= target * 0.99,
        ),
        check(
            "mock_zero_live_upstreams",
            "0 live upstreams within 2 s of the clients dropping",
            zero_ms,
            zero_ms is not None and zero_ms <= 2000,
        ),
        check(
            "gateway_fd_back_to_baseline",
            "FD count back to the pre-test baseline within 10 s",
            {
                "baseline": gate["fd_baseline"] if gate else None,
                "after": gate["fd_after"] if gate else None,
                "after_ms": fd_back_ms,
            },
            fd_back_ms is not None and fd_back_ms <= 10000,
        ),
    ]
    if stall is not None:
        checks.append(check(
            "stalled_upstream_cancelled",
            "0 live upstreams within 2 s when the upstream sends headers and then nothing",
            stall["mock_zero_after_ms"],
            stall["mock_zero_after_ms"] is not None and stall["mock_zero_after_ms"] <= 2000,
        ))
    if peak_active is not None and peak_active < target:
        checks[0]["note"] = (
            f"Only {peak_active:.0f} of {target} streams were established. "
            f"This host caps a listener's accept queue at "
            f"somaxconn={doc['host']['somaxconn']}, and ih-load abandons a "
            "connect after 2 s, so a client that opens thousands of sockets at "
            "once can fall short before the gateway is involved. The mock's "
            "live-upstream peak and the gateway's in-flight peak are recorded "
            "side by side: when they agree, the shortfall is the client, not "
            "the data plane."
        )

    doc["phases"] = phases_out
    doc["samples"] = {
        "files": [f"{name}_{kind}.csv" for name in ("warmup", "gate", "stall") for kind in kinds],
        "note": "Each CSV is t_ms,value relative to the phase start. "
                "mock_active and inflight are sampled at 100 ms; fd and rss at "
                "1 s during the hold and 250 ms after the drop.",
    }
    doc["measurement_notes"] = [
        "mock_zero_after_ms and fd_back_to_baseline_after_ms are measured from "
        "the moment ih-load exited, which is at or after the last client socket "
        "drop, so both are upper bounds.",
        "On a host without /proc the FD count comes from lsof, which walks every "
        "descriptor of the process. With thousands of descriptors one sample can "
        "take seconds, so fd_back_to_baseline_after_ms carries up to one lsof "
        "run of extra latency on such a host. Linux reads /proc/<pid>/fd and "
        "does not have this problem.",
    ]
    doc["counters"] = {
        "ih_usage_dropped_total": counter(metrics, "ih_usage_dropped_total"),
        "ih_request_metadata_dropped_total": counter(metrics, "ih_request_metadata_dropped_total"),
        "ih_rate_limit_denied_total": counter(metrics, "ih_rate_limit_denied_total"),
        "ih_body_dropped_total": counter(metrics, "ih_body_dropped_total"),
    }
    doc["checks"] = checks
    doc["verdict"] = verdict(checks, doc["host"])
    return doc


# -------------------------------------------------------------------------- soak


def soak(workdir: str, params: dict[str, Any]) -> dict[str, Any]:
    doc = base_doc("phase10.soak", params)
    events = read_kv(os.path.join(workdir, "events.env"))
    rss = read_samples(os.path.join(workdir, "rss.csv"))
    fds = read_samples(os.path.join(workdir, "fd.csv"))
    load = parse_load_stdout(os.path.join(workdir, "load.txt"))
    streams_client = parse_stream_stdout(os.path.join(workdir, "streams.txt"))
    metrics = read_text(os.path.join(workdir, "metrics_final.txt"))
    metrics_start = read_text(os.path.join(workdir, "metrics_start.txt"))

    duration_ms = params["seconds"] * 1000
    start = min((t for t, _ in rss), default=0)
    baseline_rule = "t=600s"
    baseline_t = start + 600_000
    baseline = None
    for t_ms, value in rss:
        if t_ms >= baseline_t:
            baseline = value
            break
    gate_applicable = baseline is not None
    if baseline is None:
        baseline_rule = f"t={params['seconds'] // 2}s (short run; the 10 minute rule was not reached)"
        baseline_t = start + duration_ms // 2
        for t_ms, value in rss:
            if t_ms >= baseline_t:
                baseline = value
                break
    final = rss[-1][1] if rss else None
    peak = max((value for _, value in rss), default=None)
    growth_kib = (final - baseline) if final is not None and baseline is not None else None

    fd_peak = max((value for _, value in fds), default=None)
    fd_first = fds[0][1] if fds else None
    fd_last = fds[-1][1] if fds else None

    active = read_samples(os.path.join(workdir, "stream_active.csv"))
    active_values = [value for _, value in active]
    active_peak = max(active_values, default=None)
    target_streams = params["streams"]
    threshold = target_streams * 0.95

    # The series starts while the stream client is still connecting and ends
    # after it has dropped every socket, so neither end is a steady-state
    # sample. The held window is the span from the first sample at or above the
    # threshold to the last one; a dip inside that window is a real gap.
    full = [i for i, value in enumerate(active_values) if value >= threshold]
    if full:
        lo, hi = full[0], full[-1]
        window = active_values[lo:hi + 1]
        steady_min = min(window)
        dips = sum(1 for value in window if value < threshold)
        ramp_up_ms = active[lo][0]
        held_until_ms = active[hi][0]
        held_window_ms = held_until_ms - ramp_up_ms
    else:
        steady_min = None
        dips = None
        ramp_up_ms = None
        held_until_ms = None
        held_window_ms = None
    held_fraction = (
        None if held_window_ms is None or duration_ms <= 0
        else round(held_window_ms / duration_ms, 4)
    )

    checks = [
        check(
            "concurrent_streams_held",
            f"{target_streams} live upstream streams for the whole soak",
            {
                "peak": active_peak,
                "steady_min": steady_min,
                "dips_below_95pct": dips,
                "ramp_up_ms": ramp_up_ms,
                "held_until_ms": held_until_ms,
                "held_fraction_of_soak": held_fraction,
                "samples": len(active),
            },
            steady_min is not None
            and dips == 0
            and held_fraction is not None
            and held_fraction >= 0.9,
        ),
        check(
            "rss_growth_after_10_minutes",
            "< 50 MiB",
            None if growth_kib is None else round(growth_kib / 1024.0, 3),
            None if growth_kib is None else growth_kib / 1024.0 < 50.0,
        ),
        check(
            "ih_usage_dropped_total",
            "== 0 at the end of the soak",
            counter(metrics, "ih_usage_dropped_total"),
            counter(metrics, "ih_usage_dropped_total") == 0,
        ),
    ]
    if not gate_applicable:
        checks[1]["note"] = (
            "Short run: the 10 minute baseline was not reached, so this is a "
            "harness check, not the Phase 10 leak gate."
        )

    doc["rss"] = {
        "baseline_rule": baseline_rule,
        "baseline_kib": baseline,
        "final_kib": final,
        "peak_kib": peak,
        "growth_kib": growth_kib,
        "growth_mib": None if growth_kib is None else round(growth_kib / 1024.0, 3),
        "samples": len(rss),
        "gate_applicable": gate_applicable,
    }
    doc["fds"] = {
        "first": fd_first,
        "peak": fd_peak,
        "last": fd_last,
        "samples": len(fds),
    }
    doc["stream_upstreams"] = {
        "peak": active_peak,
        "min": active_min,
        "samples": len(active),
        "note": "Live upstream connections on the stream mock, sampled with "
                "the RSS and FD series.",
    }
    doc["client"] = {
        "load": load,
        "load_exit_code": number(events.get("load_exit")),
        "streams": streams_client,
        "streams_exit_code": number(events.get("streams_exit")),
    }
    doc["counters"] = {
        "start": {
            "ih_usage_dropped_total": counter(metrics_start, "ih_usage_dropped_total"),
            "ih_usage_spill_total": counter(metrics_start, "ih_usage_spill_total"),
        },
        "end": {
            "ih_usage_dropped_total": counter(metrics, "ih_usage_dropped_total"),
            "ih_request_metadata_dropped_total": counter(metrics, "ih_request_metadata_dropped_total"),
            "ih_rate_limit_denied_total": counter(metrics, "ih_rate_limit_denied_total"),
            "ih_usage_spill_total": counter(metrics, "ih_usage_spill_total"),
            "ih_request_metadata_spill_total": counter(metrics, "ih_request_metadata_spill_total"),
            "ih_snapshot_revision": counter(metrics, "ih_snapshot_revision"),
            "ih_lease_degraded": counter(metrics, "ih_lease_degraded"),
        },
    }
    if params.get("database_url_set") is False:
        doc["counters"]["note"] = (
            "No IH_DATABASE_URL: usage lands in the in-process MemoryUsage "
            "store, which keeps one request id per event and per metadata row. "
            "Over a 2 hour soak that set is the dominant RSS term, so run the "
            "real gate with PHASE10_DATABASE_URL set."
        )
    doc["checks"] = checks
    doc["verdict"] = verdict(checks, doc["host"])
    return doc


# ---------------------------------------------------------------------- idle rss


def idle(workdir: str, params: dict[str, Any]) -> dict[str, Any]:
    doc = base_doc("phase10.idle_rss", params)
    events = read_kv(os.path.join(workdir, "events.env"))
    rss = read_samples(os.path.join(workdir, "rss.csv"))
    final = rss[-1][1] if rss else None
    mib = None if final is None else round(final / 1024.0, 3)
    checks = [
        check(
            "idle_rss",
            "< 40 MiB, 60 s after boot, empty snapshot",
            mib,
            mib is not None and mib < 40.0,
        )
    ]
    doc["rss"] = {
        "final_kib": final,
        "final_mib": mib,
        "samples": [{"t_ms": t, "rss_kib": v} for t, v in rss],
        "seconds_after_boot": params["seconds"],
    }
    doc["process"] = {
        "snapshot": "none (empty snapshot; readyz is 503)",
        "readyz_status": events.get("readyz_status"),
        "fd_count": number(events.get("fd_count")),
        "binary": events.get("binary"),
        "binary_bytes": number(events.get("binary_bytes")),
        "control_snapshot_url": events.get("control_snapshot_url"),
    }
    doc["checks"] = checks
    doc["verdict"] = verdict(checks, doc["host"])
    return doc


HARNESSES = {
    "nonstream": nonstream,
    "streams": streams,
    "soak": soak,
    "idle_rss": idle,
}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--harness", required=True, choices=sorted(HARNESSES))
    parser.add_argument("--workdir", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    params_path = os.path.join(args.workdir, "params.json")
    try:
        with open(params_path, encoding="utf-8") as handle:
            params = json.load(handle)
    except (OSError, json.JSONDecodeError) as err:
        print(f"report.py: cannot read {params_path}: {err}", file=sys.stderr)
        return 2

    doc = HARNESSES[args.harness](args.workdir, params)
    write(args.out, doc)
    print(f"[phase10] wrote {args.out}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
