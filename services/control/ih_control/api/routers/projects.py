"""Projects."""

import uuid

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from ih_control.api.deps import get_db, require_actor
from ih_control.api.schemas import (
    ProjectCreate,
    ProjectPatch,
)
from ih_control.api.support import (
    _audit,
    _cidrs,
    _flush,
    _now,
    _project,
    _project_json,
    _slug,
    _team,
)
from ih_control.auth.rbac import Actor, allows
from ih_control.db.models import (
    Project,
    RoutePolicy,
    RoutePolicyTarget,
    VirtualKey,
)
from ih_control.ids import uuid7
from ih_control.tokens import (
    b64_encode,
)

router = APIRouter()

@router.get("/teams/{team_id}/projects")
def list_projects(
    team_id: uuid.UUID, actor: Actor = Depends(require_actor), db: Session = Depends(get_db)
):
    team = _team(db, actor, team_id, "project.read")
    rows = db.scalars(select(Project).where(Project.team_id == team.id)).all()
    return [
        _project_json(project)
        for project in rows
        if allows(actor, "project.read", project.org_id, project.team_id, project.environment)
    ]

@router.post("/teams/{team_id}/projects", status_code=201)
def create_project(
    team_id: uuid.UUID,
    body: ProjectCreate,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    team = _team(db, actor, team_id, "project.create")
    project = Project(
        id=uuid7(),
        org_id=team.org_id,
        team_id=team.id,
        name=body.name,
        slug=_slug(body.slug),
        environment=body.environment,
        ip_allowlist=[],
        created_at=_now(),
    )
    db.add(project)
    _flush(db)
    _audit(
        db,
        request,
        actor,
        action="project.create",
        org_id=team.org_id,
        target_type="project",
        target_id=str(project.id),
        bump=True,
    )
    return _project_json(project)

@router.patch("/projects/{project_id}")
def patch_project(
    project_id: uuid.UUID,
    body: ProjectPatch,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    project = _project(db, actor, project_id, "project.update")
    if body.environment is not None:
        raise HTTPException(status_code=422, detail="environment")
    if body.name is not None:
        project.name = body.name
    if body.slug is not None:
        project.slug = _slug(body.slug)
    if body.ip_allowlist is not None:
        project.ip_allowlist = _cidrs(body.ip_allowlist)
    _flush(db)
    _audit(
        db,
        request,
        actor,
        action="project.update",
        org_id=project.org_id,
        target_type="project",
        target_id=str(project.id),
        bump=True,
    )
    return _project_json(project)

@router.delete("/projects/{project_id}", status_code=204)
def delete_project(
    project_id: uuid.UUID,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    project = _project(db, actor, project_id, "project.delete")
    keys = db.scalars(select(VirtualKey).where(VirtualKey.project_id == project.id)).all()
    now = _now()
    for key in keys:
        key.revoked_at = now
        _audit(
            db,
            request,
            actor,
            action="key.revoke",
            org_id=project.org_id,
            target_type="virtual_key",
            target_id=b64_encode(bytes(key.id)),
        )
    db.flush()
    db.execute(delete(VirtualKey).where(VirtualKey.project_id == project.id))
    policy_ids = list(
        db.scalars(select(RoutePolicy.id).where(RoutePolicy.project_id == project.id))
    )
    if policy_ids:
        db.execute(delete(RoutePolicyTarget).where(RoutePolicyTarget.policy_id.in_(policy_ids)))
        db.execute(delete(RoutePolicy).where(RoutePolicy.id.in_(policy_ids)))
    _audit(
        db,
        request,
        actor,
        action="project.delete",
        org_id=project.org_id,
        target_type="project",
        target_id=str(project.id),
        bump=True,
    )
    db.delete(project)
    return Response(status_code=204)
