# Threat model

Status: Accepted with the Phase 0 design.

This is the security table for the v1 self-hosted gateway. It names the mitigation and the phase that implements it. It is not a claim of certification.

| Threat | Severity | Mitigation | Phase |
| --- | --- | --- | --- |
| Stolen virtual key used from anywhere | High | Show-once secret, SHA-256 of a 256-bit random secret, revoke, expiry, RPM/TPM. Constant-time compare. | 3, 5 |
| Attacker enumerates keys | Medium | Key id is 16 CSPRNG bytes, not a UUIDv7 timestamp. Lookup of an unknown id returns the same 401 as a bad secret. No list endpoint on the data plane. | 3 |
| Provider key read back from the API, a log, a panic, or an admin scrape | High | Write-only API. Ciphertext at rest. Encrypted snapshot. Redacted `Debug`. Logs, spans, panic messages, and admin bodies never include credential fields, `Authorization`, `cookie`, `ih_session`, or `IH_INTERNAL_TOKEN`. Core dumps are off. | 5, 6, 9, 10 |
| Revoked provider credential still served from memory or the last-known-good file | High | Credential delete skips the compile quiet period. The new snapshot omits the secret, the last-known-good file is overwritten, and a replica that does not advance is drained. The provider key is also revoked at the provider. | 5, 6 |
| Master-key file and the database backup stored together, or the key file lost with no separate copy | High | Split backup in Credential operations. No escrow in v1. Restoring Postgres without the same key does not recover provider secrets. | 0 |
| Snapshot in Redis leaked | High | AES-GCM blob. Redis requires AUTH and TLS. Compromise does not yield provider keys unless `IH_MASTER_KEY` is also leaked. | 6 |
| Older authentic snapshot written to Redis | High | Lua CAS on publish. Data plane applies only a strictly greater revision. Boot takes the max authentic revision among the private pull, Redis, and the last-known-good file. | 6 |
| Stale compile publishes a revoked key | High | Postgres `desired_revision` is the source. One compiler leader. Reconciler republishes when desired is ahead of published, including after a crash before `SET`. | 5, 6 |
| Custom base URL is a metadata address, including after the pool reconnects | High | SSRF checks below. The pool dials `pinned_addr` and does not resolve DNS. | 5, tested in 10 |
| Prompt stored by default, or written to the spill file | High | Bodies off by default. Opt-in requires object storage. Spill file is encrypted metadata only. | 7, 9 |
| Control-plane IDOR across orgs or teams | High | RBAC on every route. Matrix test plus separate cross-org and cross-team tests, both 403. | 5, tested in 10 |
| Data plane trusts any caller on the VPC for admin or for `/internal` | High | Admin port stays `127.0.0.1:8081` inside the gateway container. `/internal/snapshot` binds `0.0.0.0:8001` in the control container with no host-port publish, is not on the ingress, and is not on port 8000. Callers present `IH_INTERNAL_TOKEN`. | 1, 6 |
| Login attempts burn a CPU with argon2 | Medium | Control-plane Redis limits: 10 failures per IP per 5 minutes, 5 per email per 5 minutes. Not the data-plane bucket. | 5 |
| Bootstrap password collected from container logs | High | Written to `/var/lib/ih/bootstrap-password` mode `0600`. Not printed. Forced change on first login. | 5 |
| Client spoofs `X-Forwarded-For` to pass an IP allowlist | High | `IH_TRUSTED_PROXY_CIDRS`. Untrusted peers ignore the header. Header stripped before upstream. | 11 |
| Fallback storm against a sick provider | Medium | Attempt cap of 3, breaker, jitter, per-deployment inflight cap (default 256). 429 is not retried on the same deployment. | 4 |
| Usage of the master key from a shell history | Medium | File mode 0600, documented. Not printed in process listings if the operator uses the file form. Bootstrap docs forbid `-e IH_MASTER_KEY` in shared compose overrides that get committed. | 0 |
| TLS stripped on the public ingress | High | The ingress terminates TLS. Data-plane to upstream is HTTPS only, except `IH_ALLOW_INSECURE_UPSTREAM=1` which is refused unless the base URL host is loopback. Redis is `rediss://`. | 1, 5 |
| Denial of service by a huge body or a slow client | Medium | Body cap, header timeout, idle timeouts, max concurrent streams. Client backpressure buffer is 64 KiB. Retryable error bodies are capped at 256 KiB and are not a success-body buffer. | 1 |

We are not claiming SOC 2. Phase 11 adds OIDC, IP allowlists, and retention jobs, which are the controls an auditor would later sample. Certification is a company process, not a code phase.
