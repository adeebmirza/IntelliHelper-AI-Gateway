"""Model prices."""

import uuid

from fastapi import APIRouter, Depends, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from ih_control.api.deps import get_db, require_actor
from ih_control.api.schemas import (
    PricePut,
)
from ih_control.api.support import (
    _audit,
    _org,
    _price_json,
    _upsert_price,
)
from ih_control.auth.rbac import Actor
from ih_control.db.models import (
    Price,
)

router = APIRouter()

@router.get("/orgs/{org_id}/prices")
def list_prices(
    org_id: uuid.UUID, actor: Actor = Depends(require_actor), db: Session = Depends(get_db)
):
    _org(db, actor, org_id, "price.read", any_team=True)
    rows = db.scalars(select(Price).order_by(Price.provider, Price.provider_model)).all()
    return [_price_json(row) for row in rows]

@router.put("/orgs/{org_id}/prices")
def put_price(
    org_id: uuid.UUID,
    body: PricePut,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    _org(db, actor, org_id, "price.write")
    row = _upsert_price(
        db,
        provider=body.provider,
        provider_model=body.provider_model,
        capability=body.capability,
        input_micro_usd_per_mtok=body.input_micro_usd_per_mtok,
        output_micro_usd_per_mtok=body.output_micro_usd_per_mtok,
        cache_read_micro_usd_per_mtok=body.cache_read_micro_usd_per_mtok,
        cache_write_micro_usd_per_mtok=body.cache_write_micro_usd_per_mtok,
    )
    _audit(
        db,
        request,
        actor,
        action="price.write",
        org_id=org_id,
        target_type="price",
        target_id=f"{body.provider}/{body.provider_model}/{body.capability}",
        bump=True,
    )
    return _price_json(row)
