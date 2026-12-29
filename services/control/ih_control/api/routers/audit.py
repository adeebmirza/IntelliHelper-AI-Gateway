"""Audit events and request metadata."""

import base64
import uuid
from datetime import datetime

from fastapi import APIRouter, Depends, Query
from sqlalchemy import text
from sqlalchemy.orm import Session

from ih_control.api.deps import get_db, require_actor
from ih_control.api.support import (
    _forbid,
    _iso_exact,
    _org,
    _page_before,
    _scope_teams,
)
from ih_control.auth.rbac import Actor, allows
from ih_control.db.models import (
    Project,
)

router = APIRouter()

@router.get("/orgs/{org_id}/audit")
def audit(
    org_id: uuid.UUID,
    limit: int = Query(100, ge=1, le=500),
    action: str | None = None,
    before: datetime | None = None,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    _org(db, actor, org_id, "audit.read", any_team=True)
    params: dict = {"org": org_id, "limit": limit}
    scope = "where a.org_id = :org"
    if action is not None:
        scope += " and a.action = :action"
        params["action"] = action
    if before is not None:
        scope += " and a.created_at < :before"
        params["before"] = _page_before(before)
    if not allows(actor, "audit.read", org_id, None, None):
        # A team role sees only the targets that live in one of its own teams.
        teams = _scope_teams(actor, "audit.read", org_id)
        if not teams:
            _forbid()
        params["teams"] = teams
        params["team_texts"] = [str(team_id) for team_id in teams]
        scope += (
            " and ((a.target_type = 'team' and a.target_id = any(:team_texts))"
            " or (a.target_type = 'project' and exists (select 1 from projects p"
            " where p.id::text = a.target_id and p.team_id = any(:teams)))"
            " or (a.target_type = 'virtual_key' and exists (select 1 from virtual_keys vk"
            " join projects p on p.id = vk.project_id"
            " where encode(vk.id, 'base64') = a.target_id and p.team_id = any(:teams))))"
        )
    rows = (
        db.execute(
            text(
                "select a.id, a.actor_user_id, a.action, a.target_type, a.target_id, "
                "a.metadata, a.ip::text as ip, a.created_at "
                f"from audit_events a {scope} "
                "order by a.created_at desc, a.id desc limit :limit"
            ),
            params,
        )
        .mappings()
        .all()
    )
    events = [
        {
            "id": str(row["id"]),
            "actor_user_id": None if row["actor_user_id"] is None else str(row["actor_user_id"]),
            "action": row["action"],
            "target_type": row["target_type"],
            "target_id": row["target_id"],
            "metadata": row["metadata"],
            "ip": row["ip"],
            "created_at": _iso_exact(row["created_at"]),
        }
        for row in rows
    ]
    return {
        "events": events,
        "next_before": events[-1]["created_at"] if len(events) == limit else None,
    }

@router.get("/orgs/{org_id}/requests")
def requests(
    org_id: uuid.UUID,
    limit: int = Query(100, ge=1, le=500),
    project_id: uuid.UUID | None = None,
    before: datetime | None = None,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    _org(db, actor, org_id, "request.read", any_team=True)
    teams: list[uuid.UUID] | None = None
    if not allows(actor, "request.read", org_id, None, None):
        teams = _scope_teams(actor, "request.read", org_id)
        if not teams:
            _forbid()
    if project_id is not None:
        project = db.get(Project, project_id)
        if project is None or project.org_id != org_id:
            _forbid()
        if teams is not None and project.team_id not in teams:
            _forbid()
    params: dict = {"org": org_id, "limit": limit}
    scope = "where org_id = :org"
    if project_id is not None:
        scope += " and project_id = :project"
        params["project"] = project_id
    if before is not None:
        scope += " and created_at < :before"
        params["before"] = _page_before(before)
    if teams is not None:
        scope += " and team_id = any(:teams)"
        params["teams"] = teams
    rows = (
        db.execute(
            text(
                "select created_at, request_id, team_id, project_id, key_id, protocol, route, "
                "public_model, status, http_status, latency_ms, ttfb_ms, stream, error_code, "
                f"body_object_key from request_metadata {scope} "
                "order by created_at desc, request_id desc limit :limit"
            ),
            params,
        )
        .mappings()
        .all()
    )
    found = [
        {
            "request_id": str(row["request_id"]),
            "created_at": _iso_exact(row["created_at"]),
            "team_id": str(row["team_id"]),
            "project_id": str(row["project_id"]),
            "key_id": base64.b64encode(bytes(row["key_id"])).decode("ascii"),
            "protocol": row["protocol"],
            "route": row["route"],
            "public_model": row["public_model"],
            "status": row["status"],
            "http_status": row["http_status"],
            "latency_ms": row["latency_ms"],
            "ttfb_ms": row["ttfb_ms"],
            "stream": row["stream"],
            "error_code": row["error_code"],
            "body_object_key": row["body_object_key"],
        }
        for row in rows
    ]
    return {
        "requests": found,
        "next_before": found[-1]["created_at"] if len(found) == limit else None,
    }
