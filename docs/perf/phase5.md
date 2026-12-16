# Phase 5 compile

Measured 2026-12-16. The design budget is unchanged: one compile of 10,000 virtual keys finishes in under 1 second.

This run is a developer machine, not the design host.

## Hardware

| Item | Value |
| --- | --- |
| Machine | Apple M4, 10 cores, 16 GiB, macOS 27.2.1, arm64 |
| Python | 3.15.2 |
| Work | `Compiler.run_once` after 10,000 `virtual_keys` rows: build, schema validation, AES-GCM seal, Redis CAS |

## Gate

| Gate | Result | Measured |
| --- | --- | --- |
| Compile 10,000 keys in under 1 second | Pass | 0.417 s on Python 3.15.2. The same test passed on Python 3.12 (CI version). |
