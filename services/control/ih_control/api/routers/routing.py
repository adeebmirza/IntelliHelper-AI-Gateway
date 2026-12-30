"""Route policies."""

import uuid

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from ih_control.api.deps import get_db, require_actor
from ih_control.api.schemas import (
    RoutePut,
)
from ih_control.api.support import (
    _audit,
    _family,
    _flush,
    _guard_public_name,
    _org,
    _project,
    _route_json,
)
from ih_control.auth.rbac import Actor, allows
from ih_control.db.models import (
    Deployment,
    Project,
    ProviderCredential,
    RoutePolicy,
    RoutePolicyTarget,
)
from ih_control.ids import uuid7
from ih_control.model_names import (
    targets_by_policy,
)
from ih_control.snapshot.compile import CATALOG

router = APIRouter()

@router.get("/orgs/{org_id}/routes")
def list_routes(
    org_id: uuid.UUID, actor: Actor = Depends(require_actor), db: Session = Depends(get_db)
):
    _org(db, actor, org_id, "policy.read", any_team=True)
    projects = db.scalars(select(Project).where(Project.org_id == org_id)).all()
    visible = [
        project.id
        for project in projects
        if allows(actor, "policy.read", project.org_id, project.team_id, project.environment)
    ]
    if not visible:
        return []
    policies = db.scalars(select(RoutePolicy).where(RoutePolicy.project_id.in_(visible))).all()
    grouped = targets_by_policy(db, [policy.id for policy in policies])
    return [_route_json(policy, grouped.get(policy.id, [])) for policy in policies]

@router.put("/projects/{project_id}/routes/{model}")
def put_route(
    project_id: uuid.UUID,
    model: str,
    body: RoutePut,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    project = _project(db, actor, project_id, "policy.write", production="policy.write_production")
    if body.capability not in CATALOG:
        raise HTTPException(status_code=400, detail="capability")
    if len({target.position for target in body.targets}) != len(body.targets):
        raise HTTPException(status_code=422, detail="position")
    families = set()
    for target in body.targets:
        deployment = db.get(Deployment, target.deployment_id)
        if deployment is None or deployment.org_id != project.org_id or not deployment.enabled:
            raise HTTPException(status_code=400, detail="deployment")
        if deployment.capability != body.capability:
            raise HTTPException(status_code=400, detail="capability")
        credential = db.get(ProviderCredential, deployment.credential_id)
        if credential is None:
            raise HTTPException(status_code=400, detail="deployment")
        families.add(_family(credential.provider))
    if len(families) != 1:
        raise HTTPException(status_code=400, detail="family")
    ordered = tuple(
        target.deployment_id for target in sorted(body.targets, key=lambda item: item.position)
    )
    _guard_public_name(db, project, model, ordered)
    existing = db.scalar(
        select(RoutePolicy).where(
            RoutePolicy.project_id == project.id, RoutePolicy.public_model == model
        )
    )
    if existing is not None:
        db.execute(delete(RoutePolicyTarget).where(RoutePolicyTarget.policy_id == existing.id))
        db.delete(existing)
        db.flush()
    policy = RoutePolicy(
        id=uuid7(),
        project_id=project.id,
        public_model=model,
        capability=body.capability,
        strategy=body.strategy,
        max_attempts=body.max_attempts,
        per_try_timeout_ms=body.per_try_timeout_ms,
        total_timeout_ms=body.total_timeout_ms,
    )
    db.add(policy)
    db.flush()
    targets = []
    for target in body.targets:
        row = RoutePolicyTarget(
            policy_id=policy.id,
            position=target.position,
            deployment_id=target.deployment_id,
            weight=target.weight,
        )
        db.add(row)
        targets.append(row)
    _flush(db)
    _audit(
        db,
        request,
        actor,
        action="policy.write",
        org_id=project.org_id,
        target_type="route",
        target_id=f"{project.id}/{model}",
        bump=True,
    )
    return _route_json(policy, targets)


@router.delete("/projects/{project_id}/routes/{model}", status_code=204)
def delete_route(
    project_id: uuid.UUID,
    model: str,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    """Drop one published name from this project. The model stays in the organization."""
    project = _project(db, actor, project_id, "policy.write", production="policy.write_production")
    policy = db.scalar(
        select(RoutePolicy).where(
            RoutePolicy.project_id == project.id,
            RoutePolicy.public_model == model,
        )
    )
    if policy is None:
        raise HTTPException(status_code=404, detail="not_found")
    db.execute(delete(RoutePolicyTarget).where(RoutePolicyTarget.policy_id == policy.id))
    db.delete(policy)
    _flush(db)
    _audit(
        db,
        request,
        actor,
        action="policy.delete",
        org_id=project.org_id,
        target_type="route",
        target_id=f"{project.id}/{model}",
        bump=True,
    )
    return Response(status_code=204)
