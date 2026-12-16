# Credential operations

These procedures are the v1 runbook. `KeyProvider` stays `wrap` and `unwrap`. v1's implementation remains `LocalMasterKey`. A cloud KMS client is a later implementation of that trait, not a Phase 5 requirement. A file-backed master key is the first self-host. It is not sufficient for every later enterprise deployment.

**Rotation, independent of the application image.** Install the new 32-byte key as `IH_MASTER_KEY_NEXT` on every control-plane process and every data-plane process before the next publish. Both keys unwrap. Publish one snapshot. A replica that has only the old key rejects the new blob, keeps its previous snapshot, and does not serve a half-rotated credential. Drop the old key only after every replica's `ih_snapshot_revision` equals the published revision. Rotation rewraps DEKs. It does not re-encrypt each provider secret. Changing the key file does not require a new build.

**Emergency revocation of a provider credential.**

1. Revoke the key at the provider. The gateway cannot invalidate a secret the provider still accepts on a replica that has not caught up.
2. `DELETE /api/v1/credentials/{credential_id}` after any deployment that references it is removed or repointed. The delete bumps `desired_revision` in that transaction. The compiler skips the 200 ms quiet period for this revision.
3. The published snapshot omits that credential. Each data plane applies it on the next pull or notify, swaps the `Arc`, and overwrites the last-known-good file with the new blob. A request that already holds the previous `Arc` may finish that attempt. A request that starts after the swap does not see the secret.
4. If `ih_snapshot_revision` on a replica is still the old revision 10 seconds after the publish, drain that replica (`POST /admin/drain`) or restart it. Do not leave it on the old file.
5. Redis holds only the new blob, because the Lua CAS replaces `ih:snapshot:current` when the revision is greater. An operator with Redis access who writes the old blob back does not roll the fleet backward. The data plane ignores a revision it has already passed.

**Diagnostics.** Types that hold a provider secret, a DEK, the master key, a virtual-key secret, a session cookie, `IH_INTERNAL_TOKEN`, or `IH_ADMIN_TOKEN` do not print those bytes in `Debug` or `Display`. Panic messages interpolate ids and status codes, not secret strings. `RUST_BACKTRACE` is safe only because those strings are not in the panic payload. `/metrics`, `/readyz`, and `/admin/drain` return counters, revisions, and status text. They do not return snapshot JSON, credentials, or the master key. Logs and spans keep the denylist in Observability.

**Core dumps.** Before it loads a snapshot, `ih-gateway` sets `RLIMIT_CORE` to 0. A core file would contain every provider secret in the decrypted snapshot, and v1 does not scrub one. `IH_ALLOW_CORE_DUMPS=1` skips the limit for a private debug host. The startup log then records one line that a dump will contain provider secrets, and that line does not contain a secret. The default is off. Compose does not set the flag.

**Backup and restore.**

- Back up Postgres and back up the master-key file as two separate secrets. The key file is mode `0600`. It is not in the database dump, not in the same object bucket as that dump, and not in git. Compose reads it from the file, not from a committed `.env`.
- Restore the key file first, then Postgres, then the control plane. The compiler republishes. Gateways pull. A gateway started with a different key rejects the blob and keeps its last-known-good file, or exits non-zero if it has none. Do not generate a fresh key to "unwedge" an old database.
- Loss of the master key, with no offline copy, is loss of the stored provider secrets. There is no escrow in v1. Create a new key file and new provider credentials. Virtual keys, org structure, and usage rows are not encrypted with the master key and remain. Credential ciphertext rows stay unreadable.
- `IH_MASTER_KEY_NEXT` during rotation is backed up with the same split as the current key, and the old key is kept until the fleet metric shows the new revision.

**Snapshot pull residual.** A fresh replica, with an empty last-known-good file, while the control plane is down, can still be fed an older authentic Redis blob, because boot then has only Redis to read. The reconciler removes that window once the control plane answers. The test writes an older authentic blob to Redis while the control plane is up and asserts a new process stays on the higher revision fetched from `http://ih-control:8001/internal/snapshot`. The gateway does not dial `127.0.0.1:8001`. The same test asserts port 8000 has no `/internal/snapshot`.
