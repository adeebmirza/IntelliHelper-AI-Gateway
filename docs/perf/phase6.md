# Phase 6 lab

Measured 2026-12-16. The numeric gates are unchanged. This file records the run.

The design host is a dedicated 4 vCPU / 8 GiB Linux machine. This run is a developer machine. It is not that host.

## Hardware

| Item | Value |
| --- | --- |
| Machine | Apple M4, 10 cores, 16 GiB, macOS 27.2.1, arm64 |
| Build | release (`opt-level = 3`, thin LTO, `codegen-units = 1`) |
| Path | loopback, no TLS, client and mock in the same process tree |
| Snapshot | 1,000 virtual keys, org RPM and TPM 100,000,000, no budget |
| Body | 1024 bytes |

## Gates

| Gate | Result | Measured |
| --- | --- | --- |
| 2,000 successful non-stream requests/s for 60s, limits above the offered load, p99 overhead < 5 ms | Pass | 120,000 / 120,000 succeeded. Wall clock 60.001s (1,999.97 successes per wall-clock second). In-process overhead p99 upper bound `le="0.0005"`. External TTFB p50 0.228 ms, p99 0.982 ms. |
| 10,000 keys: JSON under 15 MiB, decrypt plus publish under 50 ms | Pass | JSON 3,180,565 bytes. `open_snapshot`, parse, and `try_publish` took 22.5 ms. |

The CI smoke stays at 300 requests/s for 15 seconds with the same 1,000-key snapshot. That run passed with overhead p99 upper bound `le="0.0005"` against the 15 ms smoke limit.
