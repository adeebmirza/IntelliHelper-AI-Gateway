"""Budgets."""

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from ih_control.api.deps import get_db, require_actor
from ih_control.api.schemas import (
    BudgetPut,
)
from ih_control.api.support import (
    _audit,
    _flush,
    _forbid,
    _need,
    _scope_target,
    _scope_text,
)
from ih_control.auth.rbac import Actor
from ih_control.db.models import (
    BudgetPolicy,
)
from ih_control.ids import uuid7

router = APIRouter()

@router.get("/budgets")
def list_budgets(
    scope_type: str = Query(...),
    scope_id: str = Query(...),
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    if scope_type not in {"org", "team", "project", "key"}:
        raise HTTPException(status_code=422, detail="scope")
    canonical = _scope_text(scope_type, scope_id)
    org_id, team_id, environment = _scope_target(db, scope_type, canonical)
    _need(actor, "budget.read", org_id, team_id, environment)
    rows = db.scalars(
        select(BudgetPolicy).where(
            BudgetPolicy.scope_type == scope_type, BudgetPolicy.scope_id == canonical
        )
    ).all()
    return [
        {
            "scope_type": row.scope_type,
            "scope_id": row.scope_id,
            "period": row.period,
            "amount_micro_usd": row.amount_micro_usd,
        }
        for row in rows
    ]

@router.put("/budgets")
def put_budget(
    body: BudgetPut,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    canonical = _scope_text(body.scope_type, body.scope_id)
    org_id, team_id, environment = _scope_target(db, body.scope_type, canonical)
    _need(actor, "budget.write", org_id, team_id, environment)
    row = db.scalar(
        select(BudgetPolicy).where(
            BudgetPolicy.scope_type == body.scope_type,
            BudgetPolicy.scope_id == canonical,
            BudgetPolicy.period == body.period,
        )
    )
    if row is None:
        row = BudgetPolicy(
            id=uuid7(),
            scope_type=body.scope_type,
            scope_id=canonical,
            period=body.period,
            amount_micro_usd=body.amount_micro_usd,
        )
        db.add(row)
    else:
        row.amount_micro_usd = body.amount_micro_usd
    _flush(db)
    _audit(
        db,
        request,
        actor,
        action="budget.write",
        org_id=org_id,
        target_type="budget",
        target_id=f"{body.scope_type}:{canonical}:{body.period}",
        bump=True,
    )
    return {
        "scope_type": row.scope_type,
        "scope_id": row.scope_id,
        "period": row.period,
        "amount_micro_usd": row.amount_micro_usd,
    }

@router.delete("/budgets", status_code=204)
def delete_budget(
    request: Request,
    scope_type: str = Query(...),
    scope_id: str = Query(...),
    period: str = Query(...),
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    if period not in {"day", "month"} or scope_type not in {"org", "team", "project", "key"}:
        raise HTTPException(status_code=422, detail="scope")
    canonical = _scope_text(scope_type, scope_id)
    org_id, team_id, environment = _scope_target(db, scope_type, canonical)
    _need(actor, "budget.write", org_id, team_id, environment)
    row = db.scalar(
        select(BudgetPolicy).where(
            BudgetPolicy.scope_type == scope_type,
            BudgetPolicy.scope_id == canonical,
            BudgetPolicy.period == period,
        )
    )
    if row is None:
        _forbid()
    _audit(
        db,
        request,
        actor,
        action="budget.delete",
        org_id=org_id,
        target_type="budget",
        target_id=f"{scope_type}:{canonical}:{period}",
        bump=True,
    )
    db.delete(row)
    return Response(status_code=204)
