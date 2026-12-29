"""Admin keys."""

import uuid

from fastapi import APIRouter, Depends, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from ih_control.api.deps import get_db, require_actor
from ih_control.api.schemas import (
    AdminKeyCreate,
)
from ih_control.api.support import (
    _admin_json,
    _audit,
    _created_by,
    _flush,
    _forbid,
    _need,
    _now,
    _org,
)
from ih_control.auth.rbac import Actor
from ih_control.db.models import (
    AdminKey,
)
from ih_control.tokens import (
    ADMIN_PREFIX,
    b64_decode_path_id,
    b64_encode,
    format_token,
    new_id_and_secret,
    sha256,
)

router = APIRouter()

@router.post("/orgs/{org_id}/admin-keys", status_code=201)
def create_admin_key(
    org_id: uuid.UUID,
    body: AdminKeyCreate,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    _org(db, actor, org_id, "admin_key.create")
    key_id, secret = new_id_and_secret()
    row = AdminKey(
        id=key_id,
        org_id=org_id,
        name=body.name,
        secret_hash=sha256(secret),
        expires_at=body.expires_at,
        revoked_at=None,
        created_by=_created_by(actor),
        created_at=_now(),
    )
    db.add(row)
    _flush(db)
    _audit(
        db,
        request,
        actor,
        action="admin_key.create",
        org_id=org_id,
        target_type="admin_key",
        target_id=b64_encode(key_id),
    )
    payload = _admin_json(row, token=format_token(ADMIN_PREFIX, key_id, secret))
    payload.pop("revoked_at", None)
    payload.pop("created_at", None)
    return payload

@router.get("/orgs/{org_id}/admin-keys")
def list_admin_keys(
    org_id: uuid.UUID, actor: Actor = Depends(require_actor), db: Session = Depends(get_db)
):
    _org(db, actor, org_id, "admin_key.create")
    rows = db.scalars(select(AdminKey).where(AdminKey.org_id == org_id)).all()
    return [_admin_json(row) for row in rows]

@router.post("/admin-keys/{key_id}/revoke")
def revoke_admin_key(
    key_id: str,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    raw = b64_decode_path_id(key_id, 16)
    row = db.get(AdminKey, raw) if raw is not None else None
    if row is None:
        _forbid()
    _need(actor, "admin_key.revoke", row.org_id)
    if row.revoked_at is None:
        row.revoked_at = _now()
        _audit(
            db,
            request,
            actor,
            action="admin_key.revoke",
            org_id=row.org_id,
            target_type="admin_key",
            target_id=b64_encode(bytes(row.id)),
        )
    return _admin_json(row)
