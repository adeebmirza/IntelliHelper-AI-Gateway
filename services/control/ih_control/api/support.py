"""Helpers shared by the control-plane routers."""

import ipaddress
import re
import uuid
from datetime import UTC, date, datetime
from typing import NoReturn

import httpx
from fastapi import HTTPException, Request, Response
from sqlalchemy import delete, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ih_control.audit import record
from ih_control.auth import oidc
from ih_control.auth.rbac import Actor, allows, allows_any_team
from ih_control.clock import iso_z as _iso
from ih_control.db.models import (
    AdminKey,
    Deployment,
    IdentityProvider,
    Invitation,
    Organization,
    OrgMembership,
    Price,
    Project,
    ProviderCredential,
    RateLimitPolicy,
    RoutePolicy,
    RoutePolicyTarget,
    Team,
    TeamMembership,
    User,
    VirtualKey,
)
from ih_control.ids import uuid7
from ih_control.model_names import (
    AliasError,
    apply_call_name,
    lock_call_names,
    route_name_conflict,
    targets_by_policy,
)
from ih_control.providers.catalog import (
    ProviderInputError,
    protocol_family,
)
from ih_control.providers.search import BY_ID as SEARCH_ENGINES
from ih_control.tokens import (
    ADMIN_PREFIX,
    b64_decode,
    b64_encode,
    sha256,
)

_SLUG = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
_WEEK = 7 * 24 * 3600

def _iso_exact(value: datetime | None) -> str | None:
    """Second-resolution `_iso` would drop rows across a page boundary."""
    if value is None:
        return None
    return value.astimezone(UTC).isoformat()

def _page_before(value: datetime | None) -> datetime | None:
    if value is None or value.tzinfo is not None:
        return value
    return value.replace(tzinfo=UTC)

def _now() -> datetime:
    return datetime.now(UTC)

def _ip(request: Request) -> str | None:
    host = request.client.host if request.client else None
    if not host:
        return None
    try:
        ipaddress.ip_address(host)
    except ValueError:
        return None
    return host

def _slug(value: str) -> str:
    if not _SLUG.fullmatch(value):
        raise HTTPException(status_code=422, detail="slug")
    return value

def _created_by(actor: Actor) -> uuid.UUID:
    if actor.user_id is not None:
        return actor.user_id
    if actor.admin_key_owner_id is not None:
        return actor.admin_key_owner_id
    raise HTTPException(status_code=401, detail="unauthorized")

def _forbid() -> NoReturn:
    raise HTTPException(status_code=403, detail="forbidden")

def _need(
    actor: Actor,
    permission: str,
    org_id: uuid.UUID,
    team_id: uuid.UUID | None = None,
    environment: str | None = None,
    *,
    any_team: bool = False,
) -> None:
    allowed = (
        allows_any_team(actor, permission, org_id, environment)
        if any_team
        else allows(actor, permission, org_id, team_id, environment)
    )
    if not allowed:
        _forbid()

def _flush(db: Session) -> None:
    try:
        db.flush()
    except IntegrityError as err:
        db.rollback()
        raise HTTPException(status_code=409, detail="conflict") from err

def _org(db: Session, actor: Actor, org_id: uuid.UUID, permission: str, *, any_team: bool = False):
    org = db.get(Organization, org_id)
    if org is None:
        _forbid()
    _need(actor, permission, org_id, any_team=any_team)
    return org

def _team(db: Session, actor: Actor, team_id: uuid.UUID, permission: str) -> Team:
    team = db.get(Team, team_id)
    if team is None:
        _forbid()
    _need(actor, permission, team.org_id, team.id)
    return team

def _project(
    db: Session,
    actor: Actor,
    project_id: uuid.UUID,
    permission: str,
    production: str | None = None,
) -> Project:
    project = db.get(Project, project_id)
    if project is None:
        _forbid()
    _need(actor, permission, project.org_id, project.team_id, project.environment)
    if project.environment == "production" and production is not None:
        _need(actor, production, project.org_id, project.team_id, project.environment)
    return project

def _cookies(response: Response, request: Request, session: str, csrf: str) -> None:
    secure = not request.app.state.runtime.settings.dev_insecure_cookies
    response.set_cookie(
        "ih_session", session, httponly=True, secure=secure, samesite="lax", path="/", max_age=_WEEK
    )
    response.set_cookie(
        "ih_csrf", csrf, httponly=False, secure=secure, samesite="lax", path="/", max_age=_WEEK
    )

def _audit(db: Session, request: Request, actor: Actor | None, **kwargs) -> None:
    user_id = None if actor is None else actor.user_id
    if actor is not None and actor.kind == "admin_key":
        user_id = None
        extra = dict(kwargs.get("extra") or {})
        if actor.admin_key_id is not None:
            extra["admin_key_id"] = b64_encode(actor.admin_key_id)
        kwargs["extra"] = extra
    record(db, actor_user_id=user_id, ip=_ip(request), **kwargs)

def _family(provider: str) -> str:
    try:
        return protocol_family(provider)
    except ProviderInputError as err:
        raise HTTPException(status_code=400, detail=err.code) from err

def _scope_text(scope_type: str, scope_id: str) -> str:
    if scope_type == "key":
        raw = b64_decode(scope_id, 16)
        if raw is None:
            raise HTTPException(status_code=422, detail="scope_id")
        return b64_encode(raw)
    try:
        return str(uuid.UUID(scope_id))
    except ValueError as err:
        raise HTTPException(status_code=422, detail="scope_id") from err

def _scope_target(db: Session, scope_type: str, scope_id: str):
    if scope_type == "org":
        org = db.get(Organization, uuid.UUID(scope_id))
        if org is None:
            _forbid()
        return org.id, None, None
    if scope_type == "team":
        team = db.get(Team, uuid.UUID(scope_id))
        if team is None:
            _forbid()
        return team.org_id, team.id, None
    if scope_type == "project":
        project = db.get(Project, uuid.UUID(scope_id))
        if project is None:
            _forbid()
        return project.org_id, project.team_id, project.environment
    raw = b64_decode(scope_id, 16)
    key = db.get(VirtualKey, raw) if raw is not None else None
    if key is None:
        _forbid()
    project = db.get(Project, key.project_id)
    if project is None:
        _forbid()
    return project.org_id, project.team_id, project.environment

def _login_keys(ip: str, email: str) -> tuple[str, str]:
    digest = sha256(email.encode("utf-8")).hex()
    return f"ih:login:ip:{ip}", f"ih:login:email:{digest}"

def _limited(redis, ip: str, email: str) -> tuple[str, str]:
    ip_key, email_key = _login_keys(ip, email)
    try:
        ip_count = int(redis.get(ip_key) or 0)
        email_count = int(redis.get(email_key) or 0)
    except Exception as err:
        raise HTTPException(status_code=503, detail="rate_limit_unavailable") from err
    if ip_count >= 10 or email_count >= 5:
        raise HTTPException(status_code=429, detail="rate_limited")
    return ip_key, email_key

def _record_failure(redis, ip_key: str, email_key: str) -> None:
    try:
        for key in (ip_key, email_key):
            count = int(redis.incr(key))
            if count == 1:
                redis.expire(key, 300)
    except Exception as err:
        raise HTTPException(status_code=503, detail="rate_limit_unavailable") from err

def _oidc_limited(redis, ip: str, org: str) -> None:
    keys = (f"ih:oidc:ip:{ip}", f"ih:oidc:org:{sha256(org.encode('utf-8')).hex()}")
    try:
        counts = [int(redis.incr(key)) for key in keys]
        for key, count in zip(keys, counts, strict=True):
            if count == 1:
                redis.expire(key, 300)
    except Exception as err:
        raise HTTPException(status_code=503, detail="rate_limit_unavailable") from err
    if counts[0] > 20 or counts[1] > 10:
        raise HTTPException(status_code=429, detail="rate_limited")

def _cidrs(values: list[str]) -> list[str]:
    parsed: list[str] = []
    for value in values:
        try:
            parsed.append(str(ipaddress.ip_network(value, strict=True)))
        except ValueError as err:
            raise HTTPException(status_code=422, detail="ip_allowlist") from err
    return parsed

def _owner_count(db: Session, org_id: uuid.UUID) -> int:
    return int(
        db.scalar(
            select(func.count())
            .select_from(OrgMembership)
            .where(OrgMembership.org_id == org_id, OrgMembership.role == "owner")
        )
        or 0
    )

def _keep_owner(db: Session, org_id: uuid.UUID, user_id: uuid.UUID, new_role: str | None) -> None:
    membership = db.get(OrgMembership, (org_id, user_id))
    if membership is None or membership.role != "owner":
        return
    if new_role == "owner":
        return
    if _owner_count(db, org_id) <= 1:
        raise HTTPException(status_code=409, detail="last_owner")

def _org_json(org: Organization) -> dict:
    return {
        "id": str(org.id),
        "name": org.name,
        "slug": org.slug,
        "request_body_retention": org.request_body_retention,
        "sso_required": org.sso_required,
    }

def _project_json(project: Project) -> dict:
    return {
        "id": str(project.id),
        "org_id": str(project.org_id),
        "team_id": str(project.team_id),
        "name": project.name,
        "slug": project.slug,
        "environment": project.environment,
        "ip_allowlist": [str(item) for item in (project.ip_allowlist or [])],
    }

def _key_project_ids(db: Session, key: VirtualKey) -> list[str]:
    from ih_control.db.models import VirtualKeyProject

    rows = db.scalars(
        select(VirtualKeyProject)
        .where(VirtualKeyProject.key_id == key.id)
        .order_by(VirtualKeyProject.position, VirtualKeyProject.project_id)
    ).all()
    return [str(row.project_id) for row in rows]


def _grant_key_projects(db: Session, key: VirtualKey, project_ids: list[uuid.UUID]) -> None:
    from ih_control.db.models import VirtualKeyProject

    for position, project_id in enumerate(project_ids):
        db.add(VirtualKeyProject(key_id=key.id, project_id=project_id, position=position))
    _flush(db)


def _key_json(db: Session, key: VirtualKey) -> dict:
    return {
        "id": b64_encode(bytes(key.id)),
        "name": key.name,
        "prefix": key.key_prefix,
        "project_ids": _key_project_ids(db, key),
        "expires_at": _iso(key.expires_at),
        "model_allowlist": None if key.model_allowlist is None else list(key.model_allowlist),
        "created_at": _iso(key.created_at),
        "revoked_at": _iso(key.revoked_at),
    }

def _credential_json(row: ProviderCredential) -> dict:
    return {
        "id": str(row.id),
        "name": row.name,
        "provider": row.provider,
        "base_url": row.base_url,
        "anthropic_version_default": row.anthropic_version_default,
        "search_engine": row.search_engine,
        "created_at": _iso(row.created_at),
    }

def _deployment_json(row: Deployment) -> dict:
    return {
        "id": str(row.id),
        "credential_id": str(row.credential_id),
        "provider_model": row.provider_model,
        "capability": row.capability,
        "alias": row.alias,
        "enabled": row.enabled,
    }

def _idp_json(row: IdentityProvider) -> dict:
    return {
        "id": str(row.id),
        "org_id": str(row.org_id),
        "issuer": row.issuer,
        "client_id": row.client_id,
        "scopes": row.scopes,
        "created_at": _iso(row.created_at),
        "updated_at": _iso(row.updated_at),
    }

def _has_idp(db: Session, org_id: uuid.UUID) -> bool:
    return (
        db.scalar(select(IdentityProvider.id).where(IdentityProvider.org_id == org_id)) is not None
    )

def _oidc_client() -> httpx.Client:
    return httpx.Client(timeout=oidc.TIMEOUT_S, follow_redirects=False)

def _redirect_uri(request: Request) -> str:
    configured = request.app.state.runtime.settings.oidc_redirect_url
    if configured:
        return configured
    return str(request.url_for("oidc_callback"))

def _sso_required(db: Session, user_id: uuid.UUID) -> bool:
    return (
        db.scalar(
            select(Organization.id)
            .join(OrgMembership, OrgMembership.org_id == Organization.id)
            .where(OrgMembership.user_id == user_id, Organization.sso_required.is_(True))
            .limit(1)
        )
        is not None
    )

def _oidc_email(claims: dict) -> str:
    email = claims.get("email")
    if not isinstance(email, str) or "@" not in email:
        raise HTTPException(status_code=403, detail="email_missing")
    if claims.get("email_verified") is not True:
        raise HTTPException(status_code=403, detail="email_unverified")
    return email.strip().lower()

def _pending_invitation(
    db: Session, org_id: uuid.UUID, email: str, now: datetime
) -> Invitation | None:
    return db.scalar(
        select(Invitation)
        .where(
            Invitation.org_id == org_id,
            Invitation.email == email,
            Invitation.accepted_at.is_(None),
            Invitation.expires_at > now,
        )
        .order_by(Invitation.created_at.desc())
        .with_for_update()
    )


def _grant_invitation(db: Session, invitation: Invitation, user: User, now: datetime) -> None:
    """Add the invited memberships. An existing organization role is left as it is."""
    if db.get(OrgMembership, (invitation.org_id, user.id)) is None:
        db.add(
            OrgMembership(
                org_id=invitation.org_id,
                user_id=user.id,
                role=invitation.org_role,
                created_at=now,
            )
        )
    if invitation.team_id is not None and invitation.team_role is not None:
        membership = db.get(TeamMembership, (invitation.team_id, user.id))
        if membership is None:
            db.add(
                TeamMembership(
                    team_id=invitation.team_id,
                    user_id=user.id,
                    role=invitation.team_role,
                    created_at=now,
                )
            )
        else:
            membership.role = invitation.team_role
    invitation.accepted_at = now


def _oidc_user(db: Session, org_id: uuid.UUID, email: str, claims: dict) -> User:
    # An existing member, or the holder of a pending invitation for this org.
    now = _now()
    user = db.scalar(select(User).where(User.email == email))
    if user is not None and db.get(OrgMembership, (org_id, user.id)) is not None:
        return user
    invitation = _pending_invitation(db, org_id, email, now)
    if invitation is None:
        raise HTTPException(status_code=403, detail="not_provisioned")
    if user is None:
        name = claims.get("name")
        user = User(
            id=uuid7(),
            email=email,
            name=name if isinstance(name, str) and name.strip() else email.split("@")[0],
            password_hash=None,
            must_change_password=False,
            disabled_at=None,
            created_at=now,
        )
        db.add(user)
        _flush(db)
    _grant_invitation(db, invitation, user, now)
    return user

def _member_json(db: Session, membership: TeamMembership) -> dict:
    user = db.get(User, membership.user_id)
    return {
        "user_id": str(membership.user_id),
        "email": user.email if user is not None else "",
        "role": membership.role,
    }

def _guard_search_deployment(
    credential: ProviderCredential, provider_model: str, capability: str
) -> None:
    if credential.provider == "search":
        if capability != "search.query" or provider_model != credential.search_engine:
            raise HTTPException(status_code=400, detail="search_engine")
        if credential.search_engine not in SEARCH_ENGINES:
            raise HTTPException(status_code=400, detail="search_engine")
        return
    if capability == "search.query":
        raise HTTPException(status_code=400, detail="capability")

def _drop_routes_for_deployment(db: Session, deployment_id: uuid.UUID) -> None:
    policy_ids = set(
        db.scalars(
            select(RoutePolicyTarget.policy_id).where(
                RoutePolicyTarget.deployment_id == deployment_id
            )
        ).all()
    )
    if not policy_ids:
        return
    db.execute(delete(RoutePolicyTarget).where(RoutePolicyTarget.deployment_id == deployment_id))
    db.flush()
    for policy_id in policy_ids:
        left = db.scalar(
            select(func.count())
            .select_from(RoutePolicyTarget)
            .where(RoutePolicyTarget.policy_id == policy_id)
        )
        if not left:
            db.execute(delete(RoutePolicy).where(RoutePolicy.id == policy_id))
    db.flush()

def _raise_alias(err: AliasError) -> None:
    status = 409 if err.code in {"alias_taken", "alias_linked"} else 400
    raise HTTPException(status_code=status, detail=err.code) from err

def _apply_alias(
    db: Session,
    deployment: Deployment,
    raw: str | None,
    publish_to: list[uuid.UUID] | None,
    actor: Actor,
) -> None:
    def ensure(owner: uuid.UUID) -> None:
        _project(db, actor, owner, "policy.write", production="policy.write_production")

    try:
        apply_call_name(db, deployment, raw, publish_to, ensure)
    except AliasError as err:
        _raise_alias(err)

def _provider_id_taken(db: Session, deployment: Deployment, provider_model: str) -> bool:
    key = provider_model.casefold()
    aliases = db.scalars(
        select(Deployment.alias).where(
            Deployment.org_id == deployment.org_id,
            Deployment.id != deployment.id,
            Deployment.alias.is_not(None),
        )
    ).all()
    return any(alias is not None and alias.casefold() == key for alias in aliases)

def _guard_public_name(
    db: Session, project: Project, model: str, target_ids: tuple[uuid.UUID, ...]
) -> None:
    lock_call_names(db, project.org_id)
    projects = db.scalars(select(Project).where(Project.org_id == project.org_id)).all()
    visible = [item.id for item in projects]
    policies = (
        db.scalars(select(RoutePolicy).where(RoutePolicy.project_id.in_(visible))).all()
        if visible
        else []
    )
    compared = [
        policy
        for policy in policies
        if not (policy.project_id == project.id and policy.public_model == model)
    ]
    grouped = targets_by_policy(db, [policy.id for policy in compared])
    routes = [
        (policy.public_model, tuple(target.deployment_id for target in grouped.get(policy.id, [])))
        for policy in compared
    ]
    aliases = [
        (row.id, row.alias)
        for row in db.scalars(select(Deployment).where(Deployment.org_id == project.org_id)).all()
    ]
    conflict = route_name_conflict(model, target_ids, aliases=aliases, routes=routes)
    if conflict is not None:
        raise HTTPException(status_code=409, detail=conflict)

def _route_json(policy: RoutePolicy, targets: list[RoutePolicyTarget]) -> dict:
    return {
        "project_id": str(policy.project_id),
        "public_model": policy.public_model,
        "capability": policy.capability,
        "strategy": policy.strategy,
        "max_attempts": policy.max_attempts,
        "per_try_timeout_ms": policy.per_try_timeout_ms,
        "total_timeout_ms": policy.total_timeout_ms,
        "targets": [
            {
                "position": target.position,
                "deployment_id": str(target.deployment_id),
                "weight": target.weight,
            }
            for target in sorted(targets, key=lambda item: item.position)
        ],
    }

def _limit_json(row: RateLimitPolicy) -> dict:
    return {
        "scope_type": row.scope_type,
        "scope_id": row.scope_id,
        "rpm": row.rpm,
        "tpm": row.tpm,
        "max_concurrent": row.max_concurrent,
    }

def _save_model_price(
    db, request, actor, org_id, provider, provider_model, capability, price
) -> None:
    _need(actor, "price.write", org_id)
    _upsert_price(
        db,
        provider=provider,
        provider_model=provider_model,
        capability=capability,
        input_micro_usd_per_mtok=price.input_micro_usd_per_mtok,
        output_micro_usd_per_mtok=price.output_micro_usd_per_mtok,
        cache_read_micro_usd_per_mtok=price.cache_read_micro_usd_per_mtok,
        cache_write_micro_usd_per_mtok=price.cache_write_micro_usd_per_mtok,
    )
    _audit(
        db,
        request,
        actor,
        action="price.write",
        org_id=org_id,
        target_type="price",
        target_id=f"{provider}/{provider_model}/{capability}",
        bump=True,
    )

def _upsert_price(
    db: Session,
    *,
    provider: str,
    provider_model: str,
    capability: str,
    input_micro_usd_per_mtok: int | None,
    output_micro_usd_per_mtok: int | None,
    cache_read_micro_usd_per_mtok: int | None,
    cache_write_micro_usd_per_mtok: int | None,
) -> Price:
    today = date.today()
    row = db.scalar(
        select(Price).where(
            Price.provider == provider,
            Price.provider_model == provider_model,
            Price.capability == capability,
            Price.effective_from == today,
        )
    )
    if row is None:
        row = Price(
            id=uuid7(),
            provider=provider,
            provider_model=provider_model,
            capability=capability,
            currency="USD",
            input_micro_usd_per_mtok=input_micro_usd_per_mtok,
            output_micro_usd_per_mtok=output_micro_usd_per_mtok,
            cache_read_micro_usd_per_mtok=cache_read_micro_usd_per_mtok,
            cache_write_micro_usd_per_mtok=cache_write_micro_usd_per_mtok,
            effective_from=today,
            source="operator",
        )
        db.add(row)
    else:
        row.input_micro_usd_per_mtok = input_micro_usd_per_mtok
        row.output_micro_usd_per_mtok = output_micro_usd_per_mtok
        row.cache_read_micro_usd_per_mtok = cache_read_micro_usd_per_mtok
        row.cache_write_micro_usd_per_mtok = cache_write_micro_usd_per_mtok
        row.source = "operator"
    _flush(db)
    return row

def _price_json(row: Price) -> dict:
    return {
        "provider": row.provider,
        "provider_model": row.provider_model,
        "capability": row.capability,
        "input_micro_usd_per_mtok": row.input_micro_usd_per_mtok,
        "output_micro_usd_per_mtok": row.output_micro_usd_per_mtok,
        "cache_read_micro_usd_per_mtok": row.cache_read_micro_usd_per_mtok,
        "cache_write_micro_usd_per_mtok": row.cache_write_micro_usd_per_mtok,
        "effective_from": row.effective_from.isoformat(),
        "source": row.source,
    }

def _admin_json(row: AdminKey, *, token: str | None = None) -> dict:
    payload = {
        "id": b64_encode(bytes(row.id)),
        "name": row.name,
        "prefix": ADMIN_PREFIX,
        "expires_at": _iso(row.expires_at),
        "revoked_at": _iso(row.revoked_at),
        "created_at": _iso(row.created_at),
    }
    if token is not None:
        payload["token"] = token
    return payload

def _scope_teams(actor: Actor, permission: str, org_id: uuid.UUID) -> list[uuid.UUID]:
    return [
        team_id
        for team_id, org in actor.team_org.items()
        if org == org_id and allows(actor, permission, org_id, team_id, None)
    ]
