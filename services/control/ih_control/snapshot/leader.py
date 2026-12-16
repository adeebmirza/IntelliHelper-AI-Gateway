"""One compiler leader. A credential delete skips the 200 ms quiet period."""

import logging
import threading
import time
import uuid

from sqlalchemy import text
from sqlalchemy.orm import Session, sessionmaker

from ih_control.audit import record, revision_is_immediate
from ih_control.crypto.provider import LocalMasterKey
from ih_control.snapshot.compile import CompileError, compile_snapshot
from ih_control.snapshot.publish import KEY_CURRENT, KEY_REVISION, publish_cas

log = logging.getLogger("ih_control.snapshot")


class Compiler:
    def __init__(
        self,
        *,
        sessions: sessionmaker,
        redis,
        keys: LocalMasterKey,
        resolve,
        allow_insecure: bool,
        schema_path,
        snapshot_path=None,
        quiet_s: float = 0.2,
        sleep=time.sleep,
        before_build=None,
        before_cas=None,
    ) -> None:
        self.sessions = sessions
        self.redis = redis
        self.keys = keys
        self.resolve = resolve
        self.allow_insecure = allow_insecure
        self.schema_path = schema_path
        self.snapshot_path = snapshot_path
        self.quiet_s = quiet_s
        self.sleep = sleep
        self.before_build = before_build
        self.before_cas = before_cas
        self.last_error: str | None = None
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def __repr__(self) -> str:
        return "Compiler([redacted])"

    def start(self) -> None:
        if self._thread is not None:
            return
        self._thread = threading.Thread(target=self._loop, name="ih-snapshot", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                result = self.run_once()
            except Exception:
                log.warning("snapshot compile failed")
                result = "error"
            if result in {"idle", "rejected", "error"}:
                self._stop.wait(2)

    def run_once(self) -> str:
        db: Session = self.sessions()
        try:
            db.execute(
                text("select pg_advisory_xact_lock(hashtext('ih_snapshot_compiler')::bigint)")
            )
            desired, published = _state(db)
            if desired <= published:
                db.commit()
                return "idle"
            revision = desired
            if not revision_is_immediate(db, revision):
                while True:
                    self.sleep(self.quiet_s)
                    desired, published = _state(db)
                    if desired <= published:
                        db.commit()
                        return "idle"
                    if desired == revision or revision_is_immediate(db, desired):
                        revision = desired
                        break
                    revision = desired
            if self.before_build is not None:
                self.before_build(revision)
                desired, published = _state(db)
                if desired != revision:
                    db.commit()
                    return "stale"
            try:
                snapshot = compile_snapshot(
                    db,
                    revision=revision,
                    keys=self.keys,
                    allow_insecure=self.allow_insecure,
                    resolve=self.resolve,
                    schema_path=self.schema_path,
                )
            except CompileError as err:
                self.last_error = err.code
                log.warning("snapshot compile rejected code=%s", err.code)
                db.commit()
                return "rejected"
            desired, _published = _state(db)
            if desired != revision:
                db.commit()
                return "stale"
            payload = snapshot.model_dump_json().encode("utf-8")
            blob = self.keys.seal_snapshot(
                payload,
                major=snapshot.schema_major,
                minor=snapshot.schema_minor,
                revision=revision,
            )
            if self.before_cas is not None:
                self.before_cas(revision, blob)
            desired, _published = _state(db)
            if desired != revision:
                db.commit()
                return "stale"
            wrote = publish_cas(self.redis, revision, blob)
            if wrote != 1:
                current = _redis_revision(self.redis)
                if current >= revision:
                    _mark_published(db, current)
                    db.commit()
                else:
                    db.commit()
                return "stale"
            _mark_published(db, revision)
            if snapshot.organizations:
                record(
                    db,
                    action="snapshot.published",
                    org_id=uuid.UUID(str(snapshot.organizations[0].id)),
                    actor_user_id=None,
                    target_type="snapshot",
                    target_id=str(revision),
                    extra={"revision": revision},
                    bump=False,
                )
            if self.snapshot_path is not None:
                self.snapshot_path.write_bytes(blob)
                self.snapshot_path.chmod(0o600)
            self.last_error = None
            db.commit()
            log.info("snapshot published revision=%s", revision)
            return "published"
        except Exception:
            db.rollback()
            raise
        finally:
            db.close()


def _mark_published(db: Session, revision: int) -> None:
    db.execute(
        text("update snapshot_state set published_revision = :revision where id = 1"),
        {"revision": revision},
    )


def _redis_revision(client) -> int:
    raw = client.get(KEY_REVISION)
    if raw is None:
        return 0
    if isinstance(raw, bytes):
        raw = raw.decode("ascii")
    return int(raw)


def _state(db: Session) -> tuple[int, int]:
    row = db.execute(
        text("select desired_revision, published_revision from snapshot_state where id = 1")
    ).one()
    return int(row[0]), int(row[1])


def read_current(redis) -> bytes | None:
    value = redis.get(KEY_CURRENT)
    if value is None:
        return None
    if isinstance(value, str):
        return value.encode("utf-8")
    return bytes(value)
