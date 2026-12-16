"""Session and admin-key authentication."""

import hmac
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from ih_control.auth.rbac import Actor
from ih_control.db.models import AdminKey, OrgMembership, Team, TeamMembership, User
from ih_control.db.models import Session as SessionRow
from ih_control.tokens import (
    DUMMY_HASH,
    decode_session_cookie,
    equal,
    is_inference_token,
    parse_admin_token,
    sha256,
)

IDLE = timedelta(hours=12)
TOUCH = timedelta(minutes=5)
_UNSAFE = {"POST", "PUT", "PATCH", "DELETE"}
_PASSWORD_CHANGE_OK = {
    ("GET", "/api/v1/me"),
    ("POST", "/api/v1/logout"),
    ("POST", "/api/v1/me/password"),
}


def get_db(request: Request):
    runtime = request.app.state.runtime
    if runtime is None or runtime.sessions is None:
        raise HTTPException(status_code=503, detail="database_unavailable")
    db = runtime.sessions()
    try:
        yield db
        db.commit()
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


def _same(left: str, right: str) -> bool:
    if len(left) != len(right):
        return False
    return hmac.compare_digest(left.encode("utf-8"), right.encode("utf-8"))


def _csrf(request: Request, actor: Actor) -> None:
    if request.method not in _UNSAFE:
        return
    header = request.headers.get("x-csrf-token") or ""
    cookie = request.cookies.get("ih_csrf") or ""
    stored = actor.csrf or ""
    if not header or not _same(header, cookie) or not _same(header, stored):
        raise HTTPException(status_code=403, detail="csrf")


def _load_admin(db: Session, token: str) -> Actor:
    parsed = parse_admin_token(token)
    if parsed is None:
        equal(sha256(b"\x00" * 32), DUMMY_HASH)
        raise HTTPException(status_code=401, detail="unauthorized")
    key_id, secret = parsed
    row = db.get(AdminKey, key_id)
    presented = sha256(secret)
    stored = bytes(row.secret_hash) if row is not None else DUMMY_HASH
    now = datetime.now(timezone.utc)
    expired = row is not None and row.expires_at is not None and row.expires_at <= now
    revoked = row is not None and row.revoked_at is not None
    if row is None or not equal(stored, presented) or revoked or expired:
        raise HTTPException(status_code=401, detail="unauthorized")
    return Actor(
        kind="admin_key",
        user_id=None,
        admin_key_id=bytes(row.id),
        admin_key_owner_id=row.created_by,
        org_roles={row.org_id: "admin_key"},
        team_roles={},
        team_org={},
        must_change_password=False,
        csrf=None,
        session_id=None,
    )


def _memberships(db: Session, user_id: uuid.UUID) -> tuple[dict, dict, dict]:
    org_roles = {
        row.org_id: row.role
        for row in db.scalars(select(OrgMembership).where(OrgMembership.user_id == user_id))
    }
    team_roles: dict[uuid.UUID, str] = {}
    team_org: dict[uuid.UUID, uuid.UUID] = {}
    rows = db.execute(
        select(TeamMembership, Team.org_id)
        .join(Team, Team.id == TeamMembership.team_id)
        .where(TeamMembership.user_id == user_id)
    ).all()
    for membership, org_id in rows:
        team_roles[membership.team_id] = membership.role
        team_org[membership.team_id] = org_id
    return org_roles, team_roles, team_org


def _load_session(db: Session, request: Request) -> Actor | None:
    cookie = request.cookies.get("ih_session")
    raw = decode_session_cookie(cookie) if cookie else None
    if raw is None:
        equal(sha256(b"\x00" * 32), DUMMY_HASH)
        return None
    digest = sha256(raw)
    row = db.scalar(select(SessionRow).where(SessionRow.token_hash == digest))
    stored = bytes(row.token_hash) if row is not None else DUMMY_HASH
    if row is None or not equal(stored, digest):
        return None
    now = datetime.now(timezone.utc)
    if now >= row.absolute_expires_at or now >= row.last_seen_at + IDLE:
        return None
    user = db.get(User, row.user_id)
    if user is None or user.disabled_at is not None:
        return None
    if now - row.last_seen_at >= TOUCH:
        row.last_seen_at = now
    org_roles, team_roles, team_org = _memberships(db, user.id)
    return Actor(
        kind="user",
        user_id=user.id,
        admin_key_id=None,
        admin_key_owner_id=None,
        org_roles=org_roles,
        team_roles=team_roles,
        team_org=team_org,
        must_change_password=user.must_change_password,
        csrf=row.csrf_token,
        session_id=row.id,
    )


def require_actor(request: Request, db: Session = Depends(get_db)) -> Actor:
    header = request.headers.get("authorization")
    if header is not None:
        scheme, _, token = header.partition(" ")
        if scheme.lower() != "bearer" or not token.strip():
            raise HTTPException(status_code=401, detail="unauthorized")
        token = token.strip()
        if is_inference_token(token):
            raise HTTPException(status_code=401, detail="unauthorized")
        actor = _load_admin(db, token)
    else:
        actor = _load_session(db, request)
        if actor is None:
            raise HTTPException(status_code=401, detail="unauthorized")
        _csrf(request, actor)
    if actor.must_change_password and request.url.path.startswith("/api/"):
        if (request.method, request.url.path) not in _PASSWORD_CHANGE_OK:
            raise HTTPException(status_code=403, detail="password change required")
    return actor
