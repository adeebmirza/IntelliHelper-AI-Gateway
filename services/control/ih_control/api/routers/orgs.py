"""Organizations and org memberships."""

import uuid

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from ih_control.api.deps import get_db, require_actor
from ih_control.api.schemas import (
    MembershipWrite,
    OrgPatch,
)
from ih_control.api.support import (
    _audit,
    _flush,
    _forbid,
    _has_idp,
    _keep_owner,
    _now,
    _org,
    _org_json,
)
from ih_control.auth.rbac import Actor, allows
from ih_control.db.models import (
    AdminKey,
    BudgetPolicy,
    Deployment,
    IdentityProvider,
    Invitation,
    Organization,
    OrgMembership,
    Project,
    ProviderCredential,
    RateLimitPolicy,
    RoutePolicy,
    RoutePolicyTarget,
    Team,
    TeamMembership,
    User,
    VirtualKey,
)
from ih_control.tokens import (
    b64_encode,
)

router = APIRouter()

@router.get("/orgs")
def list_orgs(actor: Actor = Depends(require_actor), db: Session = Depends(get_db)):
    if not actor.org_roles:
        return []
    rows = db.scalars(select(Organization).where(Organization.id.in_(actor.org_roles))).all()
    return [_org_json(org) for org in rows if allows(actor, "org.read", org.id, None, None)]

@router.patch("/orgs/{org_id}")
def patch_org(
    org_id: uuid.UUID,
    body: OrgPatch,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    org = _org(db, actor, org_id, "org.update")
    if body.name is not None:
        org.name = body.name
    if body.request_body_retention is not None:
        org.request_body_retention = body.request_body_retention
    if body.sso_required is not None:
        if body.sso_required and not _has_idp(db, org.id):
            raise HTTPException(status_code=409, detail="idp_required")
        org.sso_required = body.sso_required
    org.updated_at = _now()
    _audit(
        db,
        request,
        actor,
        action="org.update",
        org_id=org.id,
        target_type="organization",
        target_id=str(org.id),
        bump=True,
    )
    return _org_json(org)

@router.delete("/orgs/{org_id}", status_code=204)
def delete_org(
    org_id: uuid.UUID,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    org = _org(db, actor, org_id, "org.delete")
    _audit(
        db,
        request,
        actor,
        action="org.delete",
        org_id=org.id,
        target_type="organization",
        target_id=str(org.id),
        bump=True,
    )
    project_ids = list(db.scalars(select(Project.id).where(Project.org_id == org.id)))
    team_ids = list(db.scalars(select(Team.id).where(Team.org_id == org.id)))
    key_ids = [
        b64_encode(bytes(value))
        for value in db.scalars(select(VirtualKey.id).where(VirtualKey.org_id == org.id))
    ]
    if project_ids:
        policy_ids = list(
            db.scalars(select(RoutePolicy.id).where(RoutePolicy.project_id.in_(project_ids)))
        )
        if policy_ids:
            db.execute(delete(RoutePolicyTarget).where(RoutePolicyTarget.policy_id.in_(policy_ids)))
            db.execute(delete(RoutePolicy).where(RoutePolicy.id.in_(policy_ids)))
        db.execute(delete(VirtualKey).where(VirtualKey.org_id == org.id))
        db.execute(delete(Project).where(Project.id.in_(project_ids)))
    db.execute(delete(Invitation).where(Invitation.org_id == org.id))
    if team_ids:
        db.execute(delete(TeamMembership).where(TeamMembership.team_id.in_(team_ids)))
        db.execute(delete(Team).where(Team.id.in_(team_ids)))
    db.execute(delete(Deployment).where(Deployment.org_id == org.id))
    db.execute(delete(ProviderCredential).where(ProviderCredential.org_id == org.id))
    db.execute(delete(IdentityProvider).where(IdentityProvider.org_id == org.id))
    db.execute(delete(AdminKey).where(AdminKey.org_id == org.id))
    db.execute(delete(OrgMembership).where(OrgMembership.org_id == org.id))
    scope_ids = [
        str(org.id),
        *[str(item) for item in team_ids],
        *[str(item) for item in project_ids],
        *key_ids,
    ]
    if scope_ids:
        db.execute(delete(BudgetPolicy).where(BudgetPolicy.scope_id.in_(scope_ids)))
        db.execute(delete(RateLimitPolicy).where(RateLimitPolicy.scope_id.in_(scope_ids)))
    db.delete(org)
    return Response(status_code=204)

@router.post("/orgs/{org_id}/memberships")
def write_membership(
    org_id: uuid.UUID,
    body: MembershipWrite,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    _org(db, actor, org_id, "membership.manage")
    if actor.kind == "admin_key" and body.role == "owner":
        _forbid()
    if db.get(User, body.user_id) is None:
        raise HTTPException(status_code=404, detail="user")
    _keep_owner(db, org_id, body.user_id, body.role)
    row = db.get(OrgMembership, (org_id, body.user_id))
    if row is None:
        row = OrgMembership(org_id=org_id, user_id=body.user_id, role=body.role, created_at=_now())
        db.add(row)
    else:
        row.role = body.role
    _flush(db)
    _audit(
        db,
        request,
        actor,
        action="membership.write",
        org_id=org_id,
        target_type="org_membership",
        target_id=str(body.user_id),
    )
    return {"user_id": str(body.user_id), "role": body.role}

@router.delete("/orgs/{org_id}/memberships/{user_id}", status_code=204)
def delete_membership(
    org_id: uuid.UUID,
    user_id: uuid.UUID,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    _org(db, actor, org_id, "membership.manage")
    row = db.get(OrgMembership, (org_id, user_id))
    if row is None:
        _forbid()
    _keep_owner(db, org_id, user_id, None)
    _audit(
        db,
        request,
        actor,
        action="membership.delete",
        org_id=org_id,
        target_type="org_membership",
        target_id=str(user_id),
    )
    db.delete(row)
    return Response(status_code=204)
