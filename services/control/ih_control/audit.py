"""Audit rows. Snapshot-affecting mutations also bump `desired_revision`."""

import uuid
from datetime import datetime, timezone

from sqlalchemy import text
from sqlalchemy.orm import Session

from ih_control.db.models import AuditEvent
from ih_control.ids import uuid7

_DROP = {
    "authorization",
    "ciphertext",
    "cookie",
    "current_password",
    "dek_nonce",
    "dek_wrapped",
    "new_password",
    "nonce",
    "password",
    "secret",
    "token",
}


def clean_metadata(meta: dict | None) -> dict:
    if not meta:
        return {}
    return {key: value for key, value in meta.items() if key not in _DROP}


def record(
    db: Session,
    *,
    action: str,
    org_id: uuid.UUID,
    actor_user_id: uuid.UUID | None,
    target_type: str,
    target_id: str | None,
    ip: str | None = None,
    extra: dict | None = None,
    bump: bool = False,
    immediate: bool = False,
) -> int | None:
    meta = clean_metadata(extra)
    revision: int | None = None
    if bump:
        revision = int(
            db.execute(
                text(
                    "update snapshot_state set desired_revision = desired_revision + 1 "
                    "where id = 1 returning desired_revision"
                )
            ).scalar_one()
        )
        meta["revision"] = revision
        meta["immediate"] = immediate
    db.add(
        AuditEvent(
            id=uuid7(),
            org_id=org_id,
            actor_user_id=actor_user_id,
            action=action,
            target_type=target_type,
            target_id=target_id,
            meta=meta,
            ip=ip,
            created_at=datetime.now(timezone.utc),
        )
    )
    return revision


def revision_is_immediate(db: Session, revision: int) -> bool:
    row = db.execute(
        text(
            "select metadata->>'immediate' from audit_events "
            "where metadata->>'revision' = :revision and action <> 'snapshot.published' "
            "order by created_at desc limit 1"
        ),
        {"revision": str(revision)},
    ).first()
    return bool(row and row[0] == "true")
