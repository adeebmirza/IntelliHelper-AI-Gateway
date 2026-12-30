"""Deployments."""

import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ih_control.api.deps import get_db, require_actor
from ih_control.api.schemas import (
    DeploymentCreate,
    DeploymentPatch,
)
from ih_control.api.support import (
    _apply_alias,
    _audit,
    _deployment_json,
    _drop_routes_for_deployment,
    _flush,
    _forbid,
    _guard_search_deployment,
    _need,
    _now,
    _org,
    _provider_id_taken,
    _save_model_price,
)
from ih_control.auth.rbac import Actor
from ih_control.db.models import (
    Deployment,
    ProviderCredential,
    RoutePolicyTarget,
)
from ih_control.ids import uuid7

router = APIRouter()

@router.get("/orgs/{org_id}/deployments")
def list_deployments(
    org_id: uuid.UUID, actor: Actor = Depends(require_actor), db: Session = Depends(get_db)
):
    _org(db, actor, org_id, "deployment.read", any_team=True)
    rows = db.scalars(select(Deployment).where(Deployment.org_id == org_id)).all()
    return [_deployment_json(row) for row in rows]

@router.post("/orgs/{org_id}/deployments", status_code=201)
def create_deployment(
    org_id: uuid.UUID,
    body: DeploymentCreate,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    _org(db, actor, org_id, "deployment.write")
    credential = db.get(ProviderCredential, body.credential_id)
    if credential is None or credential.org_id != org_id:
        _forbid()
    _guard_search_deployment(credential, body.provider_model, body.capability)
    row = Deployment(
        id=uuid7(),
        org_id=org_id,
        credential_id=credential.id,
        provider_model=body.provider_model,
        capability=body.capability,
        enabled=True,
        created_at=_now(),
        alias=None,
    )
    db.add(row)
    _flush(db)
    if body.alias is not None and body.alias.strip():
        _apply_alias(db, row, body.alias, list(body.project_ids), actor)
    if body.price is not None:
        _save_model_price(
            db,
            request,
            actor,
            org_id,
            credential.provider,
            row.provider_model,
            row.capability,
            body.price,
        )
    _audit(
        db,
        request,
        actor,
        action="deployment.create",
        org_id=org_id,
        target_type="deployment",
        target_id=str(row.id),
        bump=True,
    )
    return _deployment_json(row)

@router.patch("/deployments/{deployment_id}")
def patch_deployment(
    deployment_id: uuid.UUID,
    body: DeploymentPatch,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    row = db.get(Deployment, deployment_id)
    if row is None:
        _forbid()
    _need(actor, "deployment.write", row.org_id)
    changing_alias = "alias" in body.model_fields_set
    changing_projects = "project_ids" in body.model_fields_set
    changing_price = "price" in body.model_fields_set and body.price is not None
    if (
        body.enabled is None
        and body.provider_model is None
        and body.capability is None
        and not changing_alias
        and not changing_projects
        and not changing_price
    ):
        raise HTTPException(status_code=400, detail="empty")
    referenced = db.scalar(
        select(func.count())
        .select_from(RoutePolicyTarget)
        .where(RoutePolicyTarget.deployment_id == row.id)
    )
    capability_change = body.capability is not None and body.capability != row.capability
    if referenced and (body.enabled is False or capability_change):
        raise HTTPException(status_code=409, detail="routes_remain")
    if body.enabled is not None:
        row.enabled = body.enabled
    if body.provider_model is not None:
        if _provider_id_taken(db, row, body.provider_model):
            raise HTTPException(status_code=409, detail="alias_taken")
        row.provider_model = body.provider_model
    if body.capability is not None:
        row.capability = body.capability
    credential = db.get(ProviderCredential, row.credential_id)
    if credential is None:
        _forbid()
    _guard_search_deployment(credential, row.provider_model, row.capability)
    if changing_alias or changing_projects:
        alias = body.alias if changing_alias else row.alias
        publish = list(body.project_ids or []) if changing_projects else None
        _apply_alias(db, row, alias, publish, actor)
    if changing_price:
        _save_model_price(
            db,
            request,
            actor,
            row.org_id,
            credential.provider,
            row.provider_model,
            row.capability,
            body.price,
        )
    _audit(
        db,
        request,
        actor,
        action="deployment.update",
        org_id=row.org_id,
        target_type="deployment",
        target_id=str(row.id),
        bump=True,
    )
    return _deployment_json(row)

@router.delete("/deployments/{deployment_id}", status_code=204)
def delete_deployment(
    deployment_id: uuid.UUID,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
    cascade: bool = Query(default=False),
):
    row = db.get(Deployment, deployment_id)
    if row is None:
        _forbid()
    _need(actor, "deployment.write", row.org_id)
    referenced = db.scalar(
        select(func.count())
        .select_from(RoutePolicyTarget)
        .where(RoutePolicyTarget.deployment_id == row.id)
    )
    if referenced and not cascade:
        raise HTTPException(status_code=409, detail="routes_remain")
    if referenced:
        _drop_routes_for_deployment(db, row.id)
    _audit(
        db,
        request,
        actor,
        action="deployment.delete",
        org_id=row.org_id,
        target_type="deployment",
        target_id=str(row.id),
        bump=True,
    )
    db.delete(row)
    return Response(status_code=204)
