"""Rate limits."""

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from ih_control.api.deps import get_db, require_actor
from ih_control.api.schemas import (
    RateLimitPut,
)
from ih_control.api.support import (
    _audit,
    _flush,
    _forbid,
    _limit_json,
    _need,
    _scope_target,
    _scope_text,
)
from ih_control.auth.rbac import Actor
from ih_control.db.models import (
    RateLimitPolicy,
)
from ih_control.ids import uuid7

router = APIRouter()

@router.get("/rate-limits")
def list_limits(
    scope_type: str = Query(...),
    scope_id: str = Query(...),
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    if scope_type not in {"org", "team", "project", "key"}:
        raise HTTPException(status_code=422, detail="scope")
    canonical = _scope_text(scope_type, scope_id)
    org_id, team_id, environment = _scope_target(db, scope_type, canonical)
    _need(actor, "rate_limit.read", org_id, team_id, environment)
    row = db.scalar(
        select(RateLimitPolicy).where(
            RateLimitPolicy.scope_type == scope_type, RateLimitPolicy.scope_id == canonical
        )
    )
    return [] if row is None else [_limit_json(row)]

@router.put("/rate-limits")
def put_limit(
    body: RateLimitPut,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    canonical = _scope_text(body.scope_type, body.scope_id)
    org_id, team_id, environment = _scope_target(db, body.scope_type, canonical)
    _need(actor, "rate_limit.write", org_id, team_id, environment)
    row = db.scalar(
        select(RateLimitPolicy).where(
            RateLimitPolicy.scope_type == body.scope_type, RateLimitPolicy.scope_id == canonical
        )
    )
    if row is None:
        row = RateLimitPolicy(
            id=uuid7(),
            scope_type=body.scope_type,
            scope_id=canonical,
            rpm=body.rpm,
            tpm=body.tpm,
            max_concurrent=body.max_concurrent,
        )
        db.add(row)
    else:
        row.rpm = body.rpm
        row.tpm = body.tpm
        row.max_concurrent = body.max_concurrent
    _flush(db)
    _audit(
        db,
        request,
        actor,
        action="rate_limit.write",
        org_id=org_id,
        target_type="rate_limit",
        target_id=f"{body.scope_type}:{canonical}",
        bump=True,
    )
    return _limit_json(row)

@router.delete("/rate-limits", status_code=204)
def delete_limit(
    request: Request,
    scope_type: str = Query(...),
    scope_id: str = Query(...),
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    if scope_type not in {"org", "team", "project", "key"}:
        raise HTTPException(status_code=422, detail="scope")
    canonical = _scope_text(scope_type, scope_id)
    org_id, team_id, environment = _scope_target(db, scope_type, canonical)
    _need(actor, "rate_limit.write", org_id, team_id, environment)
    row = db.scalar(
        select(RateLimitPolicy).where(
            RateLimitPolicy.scope_type == scope_type, RateLimitPolicy.scope_id == canonical
        )
    )
    if row is None:
        _forbid()
    _audit(
        db,
        request,
        actor,
        action="rate_limit.delete",
        org_id=org_id,
        target_type="rate_limit",
        target_id=f"{scope_type}:{canonical}",
        bump=True,
    )
    db.delete(row)
    return Response(status_code=204)
