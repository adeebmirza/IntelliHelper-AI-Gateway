"""Usage rollups."""

import base64
import uuid
from datetime import datetime, timedelta

from fastapi import APIRouter, Depends, Query
from sqlalchemy import text
from sqlalchemy.orm import Session

from ih_control.api.deps import get_db, require_actor
from ih_control.api.support import (
    _forbid,
    _now,
    _page_before,
)
from ih_control.auth.rbac import Actor, allows, allows_any_team
from ih_control.db.models import (
    Organization,
    Project,
)
from ih_control.usage.retention import MINUTE_ROLLUP_DAYS

router = APIRouter()

@router.get("/orgs/{org_id}/usage")
def usage(
    org_id: uuid.UUID,
    project_id: uuid.UUID | None = None,
    since: datetime | None = None,
    until: datetime | None = None,
    limit: int = Query(10_000, ge=1, le=50_000),
    offset: int = Query(0, ge=0),
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    if db.get(Organization, org_id) is None:
        _forbid()
    full = allows_any_team(actor, "usage.read", org_id)
    if not (full or allows_any_team(actor, "usage.read_cost_only", org_id)):
        _forbid()
    org_wide = allows(actor, "usage.read", org_id, None, None) or allows(
        actor, "usage.read_cost_only", org_id, None, None
    )
    teams: list[uuid.UUID] | None = None
    if not org_wide:
        teams = [
            team_id
            for team_id, org in actor.team_org.items()
            if org == org_id
            and (
                allows(actor, "usage.read", org_id, team_id, None)
                or allows(actor, "usage.read_cost_only", org_id, team_id, None)
            )
        ]
        if project_id is not None:
            project = db.get(Project, project_id)
            if project is None or project.org_id != org_id or project.team_id not in teams:
                _forbid()
    elif project_id is not None:
        project = db.get(Project, project_id)
        if project is None or project.org_id != org_id:
            _forbid()
    params: dict = {"org": org_id}
    scope = "where org_id = :org"
    if project_id is not None:
        scope += " and project_id = :project"
        params["project"] = project_id
    if teams is not None:
        scope += " and team_id = any(:teams)"
        params["teams"] = teams
    window_start = (
        _page_before(since) if since is not None else _now() - timedelta(days=MINUTE_ROLLUP_DAYS)
    )
    rollup_scope = scope + " and bucket_start >= :since"
    params["since"] = window_start
    params["limit"] = limit
    params["offset"] = offset
    if until is not None:
        rollup_scope += " and bucket_start < :until"
        params["until"] = _page_before(until)
    rows = db.execute(
        text(
            "select bucket_start, team_id, project_id, key_id, public_model, capability, "
            "requests, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, "
            "cost_micro_usd, "
            "case when metrics ? 'unpriced_requests' then (metrics->>'unpriced_requests')::bigint "
            "when cost_micro_usd is null then requests else 0 end as unpriced_requests, "
            "coalesce((metrics->>'cache_in_input_requests')::bigint, 0) "
            "as cache_in_input_requests, "
            "coalesce((metrics->>'cache_beside_requests')::bigint, 0) "
            "as cache_beside_requests "
            "from usage_rollups "
            f"{rollup_scope} order by bucket_start, key_id, public_model, capability "
            "limit :limit offset :offset"
        ),
        params,
    ).mappings()
    body: dict = {
        "rows": [
            {
                "bucket_start": row["bucket_start"].isoformat(),
                "team_id": str(row["team_id"]),
                "project_id": str(row["project_id"]),
                "key_id": base64.b64encode(bytes(row["key_id"])).decode("ascii"),
                "public_model": row["public_model"],
                "capability": row["capability"],
                "requests": row["requests"],
                "input_tokens": row["input_tokens"],
                "output_tokens": row["output_tokens"],
                "cache_read_tokens": row["cache_read_tokens"],
                "cache_write_tokens": row["cache_write_tokens"],
                "cost_micro_usd": row["cost_micro_usd"],
                "unpriced_requests": row["unpriced_requests"],
                "cache_in_input_requests": row["cache_in_input_requests"],
                "cache_beside_requests": row["cache_beside_requests"],
            }
            for row in rows
        ]
    }
    if full:
        found = db.execute(
            text(
                "select request_id from usage_events "
                f"{scope} order by created_at desc limit 100"
            ),
            params,
        ).scalars()
        body["request_ids"] = [str(item) for item in found]
    return body
