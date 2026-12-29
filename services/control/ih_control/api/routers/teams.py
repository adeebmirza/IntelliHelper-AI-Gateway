"""Teams and team memberships."""

import uuid

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from ih_control.api.deps import get_db, require_actor
from ih_control.api.schemas import (
    MemberPatch,
    MemberWrite,
    NameBody,
    TeamCreate,
)
from ih_control.api.support import (
    _audit,
    _flush,
    _forbid,
    _member_json,
    _now,
    _org,
    _slug,
    _team,
)
from ih_control.auth.rbac import Actor, allows
from ih_control.db.models import (
    Invitation,
    OrgMembership,
    Project,
    Team,
    TeamMembership,
)
from ih_control.ids import uuid7

router = APIRouter()

@router.get("/orgs/{org_id}/teams")
def list_teams(
    org_id: uuid.UUID, actor: Actor = Depends(require_actor), db: Session = Depends(get_db)
):
    _org(db, actor, org_id, "team.read", any_team=True)
    rows = db.scalars(select(Team).where(Team.org_id == org_id)).all()
    visible = [team for team in rows if allows(actor, "team.read", team.org_id, team.id, None)]
    return [{"id": str(team.id), "name": team.name, "slug": team.slug} for team in visible]

@router.post("/orgs/{org_id}/teams", status_code=201)
def create_team(
    org_id: uuid.UUID,
    body: TeamCreate,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    _org(db, actor, org_id, "team.create")
    team = Team(id=uuid7(), org_id=org_id, name=body.name, slug=_slug(body.slug), created_at=_now())
    db.add(team)
    _flush(db)
    _audit(
        db,
        request,
        actor,
        action="team.create",
        org_id=org_id,
        target_type="team",
        target_id=str(team.id),
        bump=True,
    )
    return {"id": str(team.id), "name": team.name, "slug": team.slug}

@router.patch("/teams/{team_id}")
def patch_team(
    team_id: uuid.UUID,
    body: NameBody,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    team = _team(db, actor, team_id, "team.update")
    team.name = body.name
    _audit(
        db,
        request,
        actor,
        action="team.update",
        org_id=team.org_id,
        target_type="team",
        target_id=str(team.id),
        bump=True,
    )
    return {"id": str(team.id), "name": team.name, "slug": team.slug}

@router.delete("/teams/{team_id}", status_code=204)
def delete_team(
    team_id: uuid.UUID,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    team = _team(db, actor, team_id, "team.delete")
    if db.scalar(select(func.count()).select_from(Project).where(Project.team_id == team.id)):
        raise HTTPException(status_code=409, detail="projects_remain")
    _audit(
        db,
        request,
        actor,
        action="team.delete",
        org_id=team.org_id,
        target_type="team",
        target_id=str(team.id),
        bump=True,
    )
    db.execute(delete(TeamMembership).where(TeamMembership.team_id == team.id))
    db.execute(delete(Invitation).where(Invitation.team_id == team.id))
    db.delete(team)
    return Response(status_code=204)

@router.get("/teams/{team_id}/members")
def list_members(
    team_id: uuid.UUID, actor: Actor = Depends(require_actor), db: Session = Depends(get_db)
):
    team = _team(db, actor, team_id, "team.read")
    rows = db.scalars(select(TeamMembership).where(TeamMembership.team_id == team.id)).all()
    return [_member_json(db, row) for row in rows]

@router.post("/teams/{team_id}/members")
def add_member(
    team_id: uuid.UUID,
    body: MemberWrite,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    team = _team(db, actor, team_id, "team.member.manage")
    if db.get(OrgMembership, (team.org_id, body.user_id)) is None:
        _forbid()
    row = db.get(TeamMembership, (team.id, body.user_id))
    if row is None:
        row = TeamMembership(
            team_id=team.id, user_id=body.user_id, role=body.role, created_at=_now()
        )
        db.add(row)
    else:
        row.role = body.role
    _flush(db)
    _audit(
        db,
        request,
        actor,
        action="team.member.write",
        org_id=team.org_id,
        target_type="team_membership",
        target_id=str(body.user_id),
    )
    return _member_json(db, row)

@router.patch("/teams/{team_id}/members/{user_id}")
def patch_member(
    team_id: uuid.UUID,
    user_id: uuid.UUID,
    body: MemberPatch,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    team = _team(db, actor, team_id, "team.member.manage")
    row = db.get(TeamMembership, (team.id, user_id))
    if row is None:
        _forbid()
    row.role = body.role
    _audit(
        db,
        request,
        actor,
        action="team.member.write",
        org_id=team.org_id,
        target_type="team_membership",
        target_id=str(user_id),
    )
    return _member_json(db, row)

@router.delete("/teams/{team_id}/members/{user_id}", status_code=204)
def delete_member(
    team_id: uuid.UUID,
    user_id: uuid.UUID,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    team = _team(db, actor, team_id, "team.member.manage")
    row = db.get(TeamMembership, (team.id, user_id))
    if row is None:
        _forbid()
    _audit(
        db,
        request,
        actor,
        action="team.member.delete",
        org_id=team.org_id,
        target_type="team_membership",
        target_id=str(user_id),
    )
    db.delete(row)
    return Response(status_code=204)
