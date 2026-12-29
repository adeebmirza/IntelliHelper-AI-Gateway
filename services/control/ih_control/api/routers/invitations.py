"""Invitations."""

import uuid
from datetime import timedelta

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from ih_control.api.deps import get_db, require_actor
from ih_control.api.schemas import (
    InvitationAccept,
    InvitationAccepted,
    InvitationCreate,
    InvitationCreated,
)
from ih_control.api.support import (
    _audit,
    _created_by,
    _flush,
    _forbid,
    _grant_invitation,
    _has_idp,
    _ip,
    _limited,
    _need,
    _now,
    _org,
    _record_failure,
)
from ih_control.auth.passwords import hash_password, verify_password
from ih_control.auth.rbac import Actor
from ih_control.clock import iso_z as _iso
from ih_control.db.models import (
    Invitation,
    Organization,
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

@router.post("/orgs/{org_id}/invitations", status_code=201, response_model=InvitationCreated)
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
    email = body.email.strip().lower()
    existing = db.scalar(select(User).where(User.email == email))
    if (
        existing is not None
        and not existing.password_hash
        and db.get(OrgMembership, (org_id, existing.id)) is None
        and not _has_idp(db, org_id)
    ):
        # A passwordless account can only prove this invite through the org's identity provider.
        raise HTTPException(status_code=409, detail="sso_required")
    if (
        existing is not None
        and body.team_id is not None
        and body.team_role is not None
        and db.get(OrgMembership, (org_id, existing.id)) is not None
    ):
        membership = db.get(TeamMembership, (body.team_id, existing.id))
        if membership is None:
            membership = TeamMembership(
                team_id=body.team_id,
                user_id=existing.id,
                role=body.team_role,
                created_at=_now(),
            )
            db.add(membership)
        else:
            membership.role = body.team_role
        _flush(db)
        _audit(
            db,
            request,
            actor,
            action="team.member.write",
            org_id=org_id,
            target_type="team_membership",
            target_id=str(existing.id),
        )
        return {
            "id": None,
            "email": existing.email,
            "expires_at": None,
            "token": None,
            "user_id": str(existing.id),
            "role": body.team_role,
        }
    token, digest = new_invite_token()
    now = _now()
    row = Invitation(
        id=uuid7(),
        org_id=org_id,
        email=email,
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

@router.post("/invitations/{invitation_id}/accept", response_model=InvitationAccepted)
def accept_invitation(
    invitation_id: uuid.UUID,
    body: InvitationAccept,
    request: Request,
    db: Session = Depends(get_db),
):
    raw = decode_invite_token(body.token)
    digest = sha256(raw) if raw is not None else sha256(b"\x00" * 32)
    row = db.get(Invitation, invitation_id, with_for_update=True)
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
    org = db.get(Organization, row.org_id)
    if org is None or org.sso_required:
        raise HTTPException(status_code=403, detail="sso_required")
    existing = db.scalar(select(User).where(User.email == row.email))
    if existing is None:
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
    else:
        if not existing.password_hash:
            raise HTTPException(status_code=403, detail="sso_required")
        redis = request.app.state.runtime.redis
        ip_key, email_key = _limited(redis, _ip(request) or "unknown", row.email)
        if existing.disabled_at is not None or not verify_password(
            existing.password_hash, body.password
        ):
            _record_failure(redis, ip_key, email_key)
            raise HTTPException(status_code=401, detail="invalid_credentials")
        user = existing
    _grant_invitation(db, row, user, now)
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
