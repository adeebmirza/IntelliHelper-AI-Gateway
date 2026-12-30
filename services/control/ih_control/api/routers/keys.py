"""Virtual keys."""

import uuid

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from ih_control.api.deps import get_db, require_actor
from ih_control.api.schemas import (
    KeyCreate,
    KeyPatch,
    ScopedKeyCreate,
)
from ih_control.api.support import (
    _audit,
    _created_by,
    _flush,
    _forbid,
    _grant_key_projects,
    _key_json,
    _need,
    _now,
    _project,
)
from ih_control.auth.rbac import Actor
from ih_control.db.models import (
    Organization,
    Project,
    VirtualKey,
    VirtualKeyProject,
)
from ih_control.tokens import (
    b64_decode_path_id,
    b64_encode,
    format_token,
    new_id_and_secret,
    sha256,
)

router = APIRouter()

@router.get("/projects/{project_id}/keys")
def list_keys(
    project_id: uuid.UUID, actor: Actor = Depends(require_actor), db: Session = Depends(get_db)
):
    project = _project(db, actor, project_id, "key.read")
    granted = select(VirtualKeyProject.key_id).where(VirtualKeyProject.project_id == project.id)
    rows = db.scalars(select(VirtualKey).where(VirtualKey.id.in_(granted))).all()
    return [_key_json(db, key) for key in rows]

@router.post("/projects/{project_id}/keys", status_code=201)
def create_key(
    project_id: uuid.UUID,
    body: KeyCreate,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    project = _project(db, actor, project_id, "key.create", production="key.create_production")
    prefix = "ihk_live_" if project.environment == "production" else "ihk_test_"
    key_id, secret = new_id_and_secret()
    db.add(
        VirtualKey(
            id=key_id,
            org_id=project.org_id,
            team_id=project.team_id,
            project_id=project.id,
            name=body.name,
            key_prefix=prefix,
            secret_hash=sha256(secret),
            model_allowlist=body.model_allowlist,
            expires_at=body.expires_at,
            revoked_at=None,
            created_by=_created_by(actor),
            created_at=_now(),
        )
    )
    _flush(db)
    key = db.get(VirtualKey, key_id)
    if key is None:
        _forbid()
    _grant_key_projects(db, key, [project.id])
    _audit(
        db,
        request,
        actor,
        action="key.create",
        org_id=project.org_id,
        target_type="virtual_key",
        target_id=b64_encode(key_id),
        bump=True,
    )
    return {
        "id": b64_encode(key_id),
        "prefix": prefix,
        "token": format_token(prefix, key_id, secret),
        "project_ids": [str(project.id)],
    }


def _creatable_projects(db: Session, actor: Actor, org_id: uuid.UUID) -> list[Project]:
    projects = db.scalars(
        select(Project).where(Project.org_id == org_id).order_by(Project.name)
    ).all()
    allowed: list[Project] = []
    for project in projects:
        try:
            _project(db, actor, project.id, "key.create", production="key.create_production")
        except HTTPException:
            continue
        allowed.append(project)
    return allowed


@router.post("/orgs/{org_id}/keys", status_code=201)
def create_scoped_key(
    org_id: uuid.UUID,
    body: ScopedKeyCreate,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    if db.get(Organization, org_id) is None:
        _forbid()
    allowed = _creatable_projects(db, actor, org_id)
    allowed_ids = {project.id for project in allowed}
    if body.scope == "projects":
        if not body.project_ids:
            raise HTTPException(status_code=400, detail="no_project")
        wanted = set(body.project_ids)
        known = set(db.scalars(select(Project.id).where(Project.org_id == org_id)).all())
        if not wanted <= known or not wanted <= allowed_ids:
            _forbid()
        chosen = [project for project in allowed if project.id in wanted]
    elif body.scope == "teams":
        if not body.team_ids:
            raise HTTPException(status_code=400, detail="no_project")
        teams = set(body.team_ids)
        chosen = [project for project in allowed if project.team_id in teams]
    else:
        chosen = list(allowed)
    environments = {project.environment for project in chosen}
    if len(environments) > 1:
        if body.environment is None:
            raise HTTPException(status_code=400, detail="mixed_environment")
        chosen = [project for project in chosen if project.environment == body.environment]
    if not chosen:
        raise HTTPException(status_code=400, detail="no_project")
    if len(chosen) > 64:
        raise HTTPException(status_code=400, detail="too_many_projects")
    chosen.sort(key=lambda project: (project.name, str(project.id)))
    primary = chosen[0]
    prefix = "ihk_live_" if primary.environment == "production" else "ihk_test_"
    key_id, secret = new_id_and_secret()
    key = VirtualKey(
        id=key_id,
        org_id=primary.org_id,
        team_id=primary.team_id,
        project_id=primary.id,
        name=body.name,
        key_prefix=prefix,
        secret_hash=sha256(secret),
        model_allowlist=body.model_allowlist,
        expires_at=body.expires_at,
        revoked_at=None,
        created_by=_created_by(actor),
        created_at=_now(),
    )
    db.add(key)
    _flush(db)
    _grant_key_projects(db, key, [project.id for project in chosen])
    _audit(
        db,
        request,
        actor,
        action="key.create",
        org_id=primary.org_id,
        target_type="virtual_key",
        target_id=b64_encode(key_id),
        bump=True,
    )
    return {
        "id": b64_encode(key_id),
        "prefix": prefix,
        "token": format_token(prefix, key_id, secret),
        "project_ids": [str(project.id) for project in chosen],
    }


@router.patch("/keys/{key_id}")
def patch_key(
    key_id: str,
    body: KeyPatch,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    raw = b64_decode_path_id(key_id, 16)
    key = db.get(VirtualKey, raw) if raw is not None else None
    if key is None:
        _forbid()
    if key.revoked_at is not None:
        raise HTTPException(status_code=409, detail="revoked")
    project = _project(db, actor, key.project_id, "key.create", production="key.create_production")
    key.model_allowlist = body.model_allowlist
    _flush(db)
    _audit(
        db,
        request,
        actor,
        action="key.update",
        org_id=project.org_id,
        target_type="virtual_key",
        target_id=b64_encode(bytes(key.id)),
        bump=True,
    )
    return _key_json(db, key)

@router.post("/keys/{key_id}/revoke")
def revoke_key(
    key_id: str,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    raw = b64_decode_path_id(key_id, 16)
    key = db.get(VirtualKey, raw) if raw is not None else None
    if key is None:
        _forbid()
    project = db.get(Project, key.project_id)
    if project is None:
        _forbid()
    _need(actor, "key.revoke", project.org_id, project.team_id, project.environment)
    if key.revoked_at is None:
        key.revoked_at = _now()
        _audit(
            db,
            request,
            actor,
            action="key.revoke",
            org_id=project.org_id,
            target_type="virtual_key",
            target_id=b64_encode(bytes(key.id)),
            bump=True,
        )
    return _key_json(db, key)
