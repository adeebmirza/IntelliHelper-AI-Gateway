"""Session login, logout, and the current user."""

from datetime import timedelta

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from ih_control.api.deps import get_db, require_actor
from ih_control.api.schemas import (
    LoginBody,
    PasswordBody,
)
from ih_control.api.support import (
    _audit,
    _cookies,
    _forbid,
    _ip,
    _limited,
    _now,
    _record_failure,
    _sso_required,
)
from ih_control.audit import record
from ih_control.auth.passwords import hash_password, verify_dummy, verify_password
from ih_control.auth.rbac import Actor
from ih_control.db.models import (
    OrgMembership,
    User,
)
from ih_control.db.models import Session as SessionRow
from ih_control.ids import uuid7
from ih_control.tokens import (
    new_csrf,
    new_session_cookie,
)

router = APIRouter()

@router.post("/login")
def login(body: LoginBody, request: Request, response: Response, db: Session = Depends(get_db)):
    email = body.email.strip().lower()
    ip = _ip(request) or "unknown"
    redis = request.app.state.runtime.redis
    ip_key, email_key = _limited(redis, ip, email)
    user = db.scalar(select(User).where(User.email == email))
    if user is None or not user.password_hash:
        verify_dummy(body.password)
        _record_failure(redis, ip_key, email_key)
        raise HTTPException(status_code=401, detail="invalid_credentials")
    if user.disabled_at is not None or not verify_password(user.password_hash, body.password):
        _record_failure(redis, ip_key, email_key)
        raise HTTPException(status_code=401, detail="invalid_credentials")
    if _sso_required(db, user.id):
        raise HTTPException(status_code=403, detail="sso_required")
    cookie, digest = new_session_cookie()
    csrf = new_csrf()
    now = _now()
    db.add(
        SessionRow(
            id=uuid7(),
            user_id=user.id,
            token_hash=digest,
            csrf_token=csrf,
            last_seen_at=now,
            absolute_expires_at=now + timedelta(days=7),
            created_at=now,
            ip=_ip(request),
            user_agent=request.headers.get("user-agent"),
        )
    )
    org_id = db.scalar(select(OrgMembership.org_id).where(OrgMembership.user_id == user.id))
    if org_id is not None:
        record(
            db,
            action="session.login",
            org_id=org_id,
            actor_user_id=user.id,
            target_type="user",
            target_id=str(user.id),
            ip=_ip(request),
        )
    _cookies(response, request, cookie, csrf)
    return {"user_id": str(user.id), "must_change_password": user.must_change_password}

@router.post("/logout", status_code=204)
def logout(
    request: Request,
    response: Response,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    if actor.session_id is not None:
        row = db.get(SessionRow, actor.session_id)
        if row is not None:
            org_id = db.scalar(
                select(OrgMembership.org_id).where(OrgMembership.user_id == row.user_id)
            )
            if org_id is not None:
                _audit(
                    db,
                    request,
                    actor,
                    action="session.logout",
                    org_id=org_id,
                    target_type="session",
                    target_id=str(row.id),
                )
            db.delete(row)
    response.delete_cookie("ih_session", path="/")
    response.delete_cookie("ih_csrf", path="/")
    return Response(status_code=204)

@router.get("/me")
def me(actor: Actor = Depends(require_actor), db: Session = Depends(get_db)):
    if actor.kind != "user" or actor.user_id is None:
        raise HTTPException(status_code=403, detail="forbidden")
    user = db.get(User, actor.user_id)
    if user is None:
        raise HTTPException(status_code=401, detail="unauthorized")
    return {
        "id": str(user.id),
        "email": user.email,
        "name": user.name,
        "must_change_password": user.must_change_password,
        "org_memberships": [
            {"org_id": str(org_id), "role": role} for org_id, role in actor.org_roles.items()
        ],
        "team_memberships": [
            {"team_id": str(team_id), "role": role} for team_id, role in actor.team_roles.items()
        ],
    }

@router.post("/me/password")
def change_password(
    body: PasswordBody,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    if actor.user_id is None:
        _forbid()
    if len(body.new_password) < 12:
        raise HTTPException(status_code=422, detail="password")
    user = db.get(User, actor.user_id)
    if (
        user is None
        or not user.password_hash
        or not verify_password(user.password_hash, body.current_password)
    ):
        raise HTTPException(status_code=401, detail="invalid_credentials")
    user.password_hash = hash_password(body.new_password)
    user.must_change_password = False
    kept = actor.session_id
    stale = delete(SessionRow).where(SessionRow.user_id == user.id)
    if kept is not None:
        stale = stale.where(SessionRow.id != kept)
    db.execute(stale)
    org_id = next(iter(actor.org_roles), None)
    if org_id is not None:
        _audit(
            db,
            request,
            actor,
            action="user.password",
            org_id=org_id,
            target_type="user",
            target_id=str(user.id),
        )
    return {"must_change_password": False}
