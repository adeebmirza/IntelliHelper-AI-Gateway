# Phase 1 lab

Measured 2026-12-16. The numeric gates are unchanged. This file records the run.

The design host is a dedicated 4 vCPU / 8 GiB Linux machine. This run is the 2 vCPU container that was requested instead. It is not that host.

## Hardware

| Item | Value |
| --- | --- |
| Container | `ih-phase1-lab`, removed after the run |
| OS | Linux 7.0.14-linuxkit, aarch64 (Docker Desktop VM) |
| CPUs | cpuset `0-1`, `cpu.max` `200000 100000` (2 CPUs) |
| Memory cap | `memory.max` 3221225472 bytes (3 GiB) |
| VM MemTotal | 8124452 KiB (the cgroup cap is 3 GiB) |
| Build | release (`opt-level = 3`, thin LTO, `codegen-units = 1`) |
| Path | loopback, no TLS, client and mock in the same container |
| Git | `2691155d1a06ec1ff6ecc51b53c2f60dce527903` |

`ih-gateway` sources are that commit. The driver was uncommitted: `crates/ih-load`, `crates/ih-mock`, `deploy/load/lab.sh`, `deploy/lab.Dockerfile`, `.dockerignore`. The mock was started with `--no-record`. Gateway access logs went to `/dev/null` so a full pipe could not stall the process. The request body and the mock response body were each 1024 bytes.

## Clock

| Mark | UTC |
| --- | --- |
| Idle RSS read | 2026-12-16T08:59:11Z |
| Gateway load | 08:59:11Z–09:00:11Z |
| Direct-to-mock load | 09:00:11Z–09:01:11Z |
| Streams | 09:01:11Z–09:01:43Z |

The direct run started when the gateway run ended. Same container, next minute.

## Gates

| Gate | Result | Measured |
| --- | --- | --- |
| 5,000 successful non-stream requests/s for 60s, success ≥ 99.9% | Pass | 300,000 / 300,000 succeeded. Schedule 5,000/s for 60s. Wall clock 60.043s (4,996.4 successes per wall-clock second). The extra 43 ms is the last in-flight responses. |
| In-process header overhead p50 < 1 ms | Pass | Upper bound `le="0.0005"` |
| In-process header overhead p99 < 5 ms | Pass | Upper bound `le="0.0005"` |
| External TTFB added delay p50 < 1 ms | Pass | 0.104 ms |
| External TTFB added delay p99 < 5 ms | Pass | 0.770 ms |
| 1,000 concurrent streams for 30s | Fail | 927 of 1,000 returned HTTP 200. 73 failed. Wall clock 32s. |
| RSS growth < 150 MiB at 1,000 streams | Not met with 1,000 streams | During the 927-stream attempt, VmRSS rose from 2,984 KiB to 36,180 KiB (32.4 MiB). |
| Mock active connections after clients drop | Pass | `active 0` |
| Idle RSS < 40 MiB | Pass | 2,696 KiB (2.63 MiB), 60s after listen, bench off, empty snapshot |

An overhead upper bound of `0.0005` is the only bucket that proves p50 < 1 ms, and it is small enough to prove p99 < 5 ms. Both proofs use the smallest `le` whose cumulative count covers the rank: `ceil(0.50 * 300000) = 150000` and `ceil(0.99 * 300000) = 297000`. The `0.0005` bucket already holds 299,766 samples.

External added delay is the load client's ceiling-rank percentile (request flush to first response byte) through the gateway, minus the same percentile against `ih-mock` directly. Per-request mock clocks were not subtracted. `x-request-id` is not forwarded, and `Instant` values are not comparable across processes.

The direct `ih-load` process also prints a `p99_le`. That line is the gateway histogram scraped from admin `/metrics`, which still held the 300,000 gateway samples. It is not a mock-path overhead.

The stream client counted failures and did not record the status or the I/O error. The run ended at 32s, so those 73 were not the 45s client deadline. Gateway access logs were discarded on this run.

## `ih_overhead_header_to_upstream_seconds`

Route `/v1/chat/completions`. Count 300,000. Sum 4.095841019 s (mean 13.7 µs). Cumulative buckets:

| le | cumulative |
| --- | --- |
| 0.0005 | 299766 |
| 0.001 | 299867 |
| 0.002 | 299930 |
| 0.005 | 299983 |
| 0.01 | 299999 |
| 0.014 | 300000 |
| 0.05 | 300000 |
| 0.1 | 300000 |
| 0.25 | 300000 |
| 0.5 | 300000 |
| 1 | 300000 |
| 5 | 300000 |
| +Inf | 300000 |

## `ih_ttfb_seconds`

Same route, upstream `00000000-0000-0000-0000-000000000005`. This is the in-process clock through upstream response headers. It includes the mock. It is not the external added-delay gate. Count 300,000. Sum 36.458766515 s.

| le | cumulative |
| --- | --- |
| 0.0005 | 296630 |
| 0.001 | 298447 |
| 0.002 | 299186 |
| 0.005 | 299751 |
| 0.01 | 299933 |
| 0.014 | 299967 |
| 0.05 | 300000 |
| 0.1 | 300000 |
| 0.25 | 300000 |
| 0.5 | 300000 |
| 1 | 300000 |
| 5 | 300000 |
| +Inf | 300000 |

p50 upper bound `0.0005`. p99 upper bound `0.001`.

## External client TTFB

Ceiling rank. Seconds.

| Path | p50 | p99 |
| --- | --- | --- |
| Through the gateway | 0.000192958 | 0.001113541 |
| Direct to the mock | 0.000088542 | 0.000343584 |
| Added (gateway minus direct) | 0.000104416 | 0.000769957 |

## Stream RSS

VmRSS of the bench-mode process, KiB, sampled once per second:

2,984 before the clients, then 18,500, 34,696, 36,164, then 36,172 for most of the hold, 36,180 near the end, 30,704 after the clients exited. Mock stats after the clients exited: `active 0`.

## Not in this run

One non-stream and one stream call through the gateway to a real upstream key were not run. No provider key was read.
