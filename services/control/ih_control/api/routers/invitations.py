"""Invitations."""

import uuid
from datetime import timedelta

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from ih_control.api.deps import get_db, require_actor
from ih_control.api.schemas import (
    InvitationAccept,
    InvitationCreate,
)
from ih_control.api.support import (
    _audit,
    _created_by,
    _flush,
    _forbid,
    _need,
    _now,
    _org,
)
from ih_control.auth.passwords import hash_password
from ih_control.auth.rbac import Actor
from ih_control.clock import iso_z as _iso
from ih_control.db.models import (
    Invitation,
    OrgMembership,
    Team,
    TeamMembership,
    User,
)
from ih_control.ids import uuid7
from ih_control.tokens import (
    decode_invite_token,
    equal,
    new_invite_token,
    sha256,
)

router = APIRouter()

@router.post("/orgs/{org_id}/invitations", status_code=201)
def create_invitation(
    org_id: uuid.UUID,
    body: InvitationCreate,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    _org(db, actor, org_id, "invitation.create", any_team=True)
    if body.team_id is not None:
        team = db.get(Team, body.team_id)
        if team is None or team.org_id != org_id:
            _forbid()
        _need(actor, "invitation.create", org_id, team.id)
    org_role = actor.org_roles.get(org_id)
    if actor.kind != "admin_key" and org_role not in {"owner", "admin"}:
        if body.org_role != "member" or body.team_id is None:
            _forbid()
        if actor.team_roles.get(body.team_id) != "team_admin":
            _forbid()
    token, digest = new_invite_token()
    now = _now()
    row = Invitation(
        id=uuid7(),
        org_id=org_id,
        email=body.email.strip().lower(),
        org_role=body.org_role,
        team_id=body.team_id,
        team_role=body.team_role,
        token_hash=digest,
        expires_at=now + timedelta(days=7),
        accepted_at=None,
        created_by=_created_by(actor),
        created_at=now,
    )
    db.add(row)
    _flush(db)
    _audit(
        db,
        request,
        actor,
        action="invitation.create",
        org_id=org_id,
        target_type="invitation",
        target_id=str(row.id),
    )
    return {
        "id": str(row.id),
        "email": row.email,
        "expires_at": _iso(row.expires_at),
        "token": token,
    }

@router.delete("/invitations/{invitation_id}", status_code=204)
def delete_invitation(
    invitation_id: uuid.UUID,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    row = db.get(Invitation, invitation_id)
    if row is None:
        _forbid()
    if row.team_id is None:
        _need(actor, "invitation.create", row.org_id)
    else:
        _need(actor, "invitation.create", row.org_id, row.team_id)
    _audit(
        db,
        request,
        actor,
        action="invitation.delete",
        org_id=row.org_id,
        target_type="invitation",
        target_id=str(row.id),
    )
    db.delete(row)
    return Response(status_code=204)

@router.post("/invitations/{invitation_id}/accept")
def accept_invitation(
    invitation_id: uuid.UUID,
    body: InvitationAccept,
    request: Request,
    db: Session = Depends(get_db),
):
    raw = decode_invite_token(body.token)
    digest = sha256(raw) if raw is not None else sha256(b"\x00" * 32)
    row = db.get(Invitation, invitation_id)
    stored = bytes(row.token_hash) if row is not None else b"\x00" * 32
    now = _now()
    if (
        row is None
        or raw is None
        or not equal(stored, digest)
        or row.accepted_at is not None
        or row.expires_at <= now
    ):
        raise HTTPException(status_code=400, detail="invitation_invalid")
    if db.scalar(select(User.id).where(User.email == row.email)) is not None:
        raise HTTPException(status_code=409, detail="conflict")
    user = User(
        id=uuid7(),
        email=row.email,
        name=body.name,
        password_hash=hash_password(body.password),
        must_change_password=False,
        disabled_at=None,
        created_at=now,
    )
    db.add(user)
    _flush(db)
    db.add(OrgMembership(org_id=row.org_id, user_id=user.id, role=row.org_role, created_at=now))
    if row.team_id is not None and row.team_role is not None:
        db.add(
            TeamMembership(team_id=row.team_id, user_id=user.id, role=row.team_role, created_at=now)
        )
    row.accepted_at = now
    _audit(
        db,
        request,
        None,
        action="invitation.accept",
        org_id=row.org_id,
        target_type="user",
        target_id=str(user.id),
    )
    return {"user_id": str(user.id)}
