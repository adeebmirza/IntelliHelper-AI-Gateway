"""`/api/v1` routes."""

import base64
import ipaddress
import json
import re
import uuid
from datetime import date, datetime, timedelta, timezone

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import RedirectResponse
from sqlalchemy import delete, func, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ih_control.api.deps import get_db, require_actor
from ih_control.api.schemas import (
    AdminKeyCreate,
    BudgetPut,
    CredentialCreate,
    DeploymentCreate,
    DeploymentPatch,
    IdpPut,
    InvitationAccept,
    InvitationCreate,
    KeyCreate,
    KeyPatch,
    LoginBody,
    MemberPatch,
    MembershipWrite,
    MemberWrite,
    ModelCheck,
    NameBody,
    OrgPatch,
    PasswordBody,
    PricePut,
    ProjectCreate,
    ProjectPatch,
    RateLimitPut,
    RoutePut,
    TeamCreate,
)
from ih_control.audit import record
from ih_control.auth import oidc
from ih_control.auth.passwords import hash_password, verify_dummy, verify_password
from ih_control.auth.rbac import Actor, allows, allows_any_team
from ih_control.crypto.provider import decrypt_provider_secret, encrypt_provider_secret
from ih_control.db.models import (
    AdminKey,
    BudgetPolicy,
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
from ih_control.db.models import Session as SessionRow
from ih_control.ids import uuid7
from ih_control.model_names import AliasError, apply_call_name, route_name_conflict
from ih_control.providers.catalog import (
    ProviderInputError,
    canonical_base_url,
    canonical_search_url,
    protocol_family,
    validate_search_credential,
    validate_secret,
)
from ih_control.providers.catalog_list import list_provider_models
from ih_control.providers.check import probe_model
from ih_control.providers.search import BY_ID as SEARCH_ENGINES
from ih_control.providers.search import engine_catalog
from ih_control.providers.search_probe import probe_search
from ih_control.snapshot.compile import CATALOG
from ih_control.ssrf import SsrfError, normalize_base_url
from ih_control.tokens import (
    ADMIN_PREFIX,
    b64_decode,
    b64_decode_path_id,
    b64_encode,
    decode_invite_token,
    equal,
    format_token,
    new_csrf,
    new_id_and_secret,
    new_invite_token,
    new_session_cookie,
    sha256,
)

router = APIRouter(prefix="/api/v1")
_SLUG = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
_WEEK = 7 * 24 * 3600


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    return value.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _iso_exact(value: datetime | None) -> str | None:
    """Second-resolution `_iso` would drop rows across a page boundary."""
    if value is None:
        return None
    return value.astimezone(timezone.utc).isoformat()


def _page_before(value: datetime | None) -> datetime | None:
    if value is None or value.tzinfo is not None:
        return value
    return value.replace(tzinfo=timezone.utc)


def _now() -> datetime:
    return datetime.now(timezone.utc)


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


def _forbid() -> None:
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
    if db.get(Organization, org_id) is None:
        _forbid()
    _need(actor, permission, org_id, any_team=any_team)
    return db.get(Organization, org_id)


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
        for key, count in zip(keys, counts):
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


def _key_json(key: VirtualKey) -> dict:
    return {
        "id": b64_encode(bytes(key.id)),
        "name": key.name,
        "prefix": key.key_prefix,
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


@router.post("/login")
def login(body: LoginBody, request: Request, response: Response, db: Session = Depends(get_db)):
    email = body.email.strip().lower()
    ip = _ip(request) or "unknown"
    redis = request.app.state.runtime.redis
    ip_key, email_key = _limited(redis, ip, email)
    user = db.scalar(select(User).where(User.email == email))
    password_hash = user.password_hash if user is not None and user.password_hash else None
    if password_hash is None:
        verify_dummy(body.password)
        _record_failure(redis, ip_key, email_key)
        raise HTTPException(status_code=401, detail="invalid_credentials")
    if user.disabled_at is not None or not verify_password(password_hash, body.password):
        _record_failure(redis, ip_key, email_key)
        raise HTTPException(status_code=401, detail="invalid_credentials")
    if _sso_required(db, user.id):
        raise HTTPException(status_code=403, detail="sso_required")
    cookie, digest = new_session_cookie()
    csrf = new_csrf()
    now = _now()
    db.add(
        SessionRow(
            id=uuid7(),
            user_id=user.id,
            token_hash=digest,
            csrf_token=csrf,
            last_seen_at=now,
            absolute_expires_at=now + timedelta(days=7),
            created_at=now,
            ip=_ip(request),
            user_agent=request.headers.get("user-agent"),
        )
    )
    org_id = db.scalar(select(OrgMembership.org_id).where(OrgMembership.user_id == user.id))
    if org_id is not None:
        record(
            db,
            action="session.login",
            org_id=org_id,
            actor_user_id=user.id,
            target_type="user",
            target_id=str(user.id),
            ip=_ip(request),
        )
    _cookies(response, request, cookie, csrf)
    return {"user_id": str(user.id), "must_change_password": user.must_change_password}


@router.post("/logout", status_code=204)
def logout(
    request: Request,
    response: Response,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    if actor.session_id is not None:
        row = db.get(SessionRow, actor.session_id)
        if row is not None:
            org_id = db.scalar(
                select(OrgMembership.org_id).where(OrgMembership.user_id == row.user_id)
            )
            if org_id is not None:
                _audit(
                    db,
                    request,
                    actor,
                    action="session.logout",
                    org_id=org_id,
                    target_type="session",
                    target_id=str(row.id),
                )
            db.delete(row)
    response.delete_cookie("ih_session", path="/")
    response.delete_cookie("ih_csrf", path="/")
    return Response(status_code=204)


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


@router.get("/orgs/{org_id}/idp")
def get_idp(
    org_id: uuid.UUID, actor: Actor = Depends(require_actor), db: Session = Depends(get_db)
):
    _org(db, actor, org_id, "org.update")
    row = db.scalar(select(IdentityProvider).where(IdentityProvider.org_id == org_id))
    if row is None:
        raise HTTPException(status_code=404, detail="idp_not_configured")
    return _idp_json(row)


@router.put("/orgs/{org_id}/idp")
def put_idp(
    org_id: uuid.UUID,
    body: IdpPut,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    org = _org(db, actor, org_id, "org.update")
    runtime = request.app.state.runtime
    allow_insecure = runtime.settings.allow_insecure_upstream
    try:
        pinned = normalize_base_url(
            body.issuer, allow_insecure=allow_insecure, resolve=runtime.resolve
        )
    except SsrfError as err:
        raise HTTPException(status_code=422, detail="issuer") from err
    with _oidc_client() as client:
        try:
            oidc.discover(
                client, pinned.base_url, allow_insecure=allow_insecure, resolve=runtime.resolve
            )
        except oidc.OidcError as err:
            raise HTTPException(status_code=422, detail="issuer_discovery") from err
    now = _now()
    row = db.scalar(select(IdentityProvider).where(IdentityProvider.org_id == org.id))
    row_id = row.id if row is not None else uuid7()
    ciphertext, nonce, dek_wrapped, dek_nonce = encrypt_provider_secret(
        runtime.keys,
        credential_id=row_id.bytes,
        org_id=org.id.bytes,
        secret=body.client_secret,
    )
    if row is None:
        row = IdentityProvider(
            id=row_id,
            org_id=org.id,
            issuer=pinned.base_url,
            client_id=body.client_id,
            scopes=body.scopes,
            ciphertext=ciphertext,
            nonce=nonce,
            dek_wrapped=dek_wrapped,
            dek_nonce=dek_nonce,
            created_at=now,
            updated_at=now,
        )
        db.add(row)
        _flush(db)
    else:
        row.issuer = pinned.base_url
        row.client_id = body.client_id
        row.scopes = body.scopes
        row.ciphertext = ciphertext
        row.nonce = nonce
        row.dek_wrapped = dek_wrapped
        row.dek_nonce = dek_nonce
        row.updated_at = now
    _audit(
        db,
        request,
        actor,
        action="idp.update",
        org_id=org.id,
        target_type="identity_provider",
        target_id=str(row.id),
    )
    return _idp_json(row)


@router.delete("/orgs/{org_id}/idp", status_code=204)
def delete_idp(
    org_id: uuid.UUID,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    org = _org(db, actor, org_id, "org.update")
    row = db.scalar(select(IdentityProvider).where(IdentityProvider.org_id == org.id))
    if row is None:
        raise HTTPException(status_code=404, detail="idp_not_configured")
    db.delete(row)
    if org.sso_required:
        org.sso_required = False
        org.updated_at = _now()
    _audit(
        db,
        request,
        actor,
        action="idp.delete",
        org_id=org.id,
        target_type="identity_provider",
        target_id=str(row.id),
    )
    return Response(status_code=204)


@router.get("/auth/oidc/login")
def oidc_login(
    request: Request,
    org: str = Query(min_length=1, max_length=64),
    db: Session = Depends(get_db),
):
    runtime = request.app.state.runtime
    _oidc_limited(runtime.redis, _ip(request) or "unknown", org)
    organization = db.scalar(select(Organization).where(Organization.slug == org))
    row = (
        None
        if organization is None
        else db.scalar(select(IdentityProvider).where(IdentityProvider.org_id == organization.id))
    )
    if row is None:
        raise HTTPException(status_code=404, detail="idp_not_configured")
    allow_insecure = runtime.settings.allow_insecure_upstream
    with _oidc_client() as client:
        try:
            provider = oidc.discover(
                client, row.issuer, allow_insecure=allow_insecure, resolve=runtime.resolve
            )
        except oidc.OidcError as err:
            raise HTTPException(status_code=502, detail="idp_unreachable") from err
    state = oidc.new_state()
    nonce = oidc.new_nonce()
    verifier = oidc.new_verifier()
    redirect_uri = _redirect_uri(request)
    oidc.save_state(
        runtime.redis,
        state,
        {
            "org_id": str(row.org_id),
            "verifier": verifier,
            "nonce": nonce,
            "redirect_uri": redirect_uri,
        },
    )
    return RedirectResponse(
        oidc.authorize_url(
            provider,
            client_id=row.client_id,
            redirect_uri=redirect_uri,
            state=state,
            nonce=nonce,
            challenge=oidc.challenge_for(verifier),
            scopes=row.scopes,
        ),
        status_code=302,
    )


def _oidc_email(claims: dict) -> str:
    email = claims.get("email")
    if not isinstance(email, str) or "@" not in email:
        raise HTTPException(status_code=403, detail="email_missing")
    if claims.get("email_verified") is not True:
        raise HTTPException(status_code=403, detail="email_unverified")
    return email.strip().lower()


def _oidc_user(db: Session, org_id: uuid.UUID, email: str, claims: dict) -> User:
    # An existing member, or the holder of a pending invitation for this org.
    now = _now()
    user = db.scalar(select(User).where(User.email == email))
    if user is not None:
        if db.get(OrgMembership, (org_id, user.id)) is None:
            raise HTTPException(status_code=403, detail="not_provisioned")
        return user
    invitation = db.scalar(
        select(Invitation)
        .where(
            Invitation.org_id == org_id,
            Invitation.email == email,
            Invitation.accepted_at.is_(None),
            Invitation.expires_at > now,
        )
        .order_by(Invitation.created_at.desc())
    )
    if invitation is None:
        raise HTTPException(status_code=403, detail="not_provisioned")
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
    db.add(OrgMembership(org_id=org_id, user_id=user.id, role=invitation.org_role, created_at=now))
    if invitation.team_id is not None and invitation.team_role is not None:
        db.add(
            TeamMembership(
                team_id=invitation.team_id,
                user_id=user.id,
                role=invitation.team_role,
                created_at=now,
            )
        )
    invitation.accepted_at = now
    return user


@router.get("/auth/oidc/callback", name="oidc_callback")
def oidc_callback(
    request: Request,
    db: Session = Depends(get_db),
    code: str | None = None,
    state: str | None = None,
    error: str | None = None,
):
    runtime = request.app.state.runtime
    if error is not None:
        raise HTTPException(status_code=400, detail="oidc_denied")
    if not code or not state:
        raise HTTPException(status_code=400, detail="oidc_state")
    saved = oidc.take_state(runtime.redis, state)
    if saved is None:
        raise HTTPException(status_code=400, detail="oidc_state")
    try:
        org_id = uuid.UUID(saved["org_id"])
        verifier = saved["verifier"]
        nonce = saved["nonce"]
        redirect_uri = saved["redirect_uri"]
    except (KeyError, ValueError, TypeError) as err:
        raise HTTPException(status_code=400, detail="oidc_state") from err
    row = db.scalar(select(IdentityProvider).where(IdentityProvider.org_id == org_id))
    if row is None:
        raise HTTPException(status_code=400, detail="idp_not_configured")
    secret = decrypt_provider_secret(
        runtime.keys,
        credential_id=row.id.bytes,
        org_id=row.org_id.bytes,
        ciphertext=bytes(row.ciphertext),
        nonce=bytes(row.nonce),
        dek_wrapped=bytes(row.dek_wrapped),
        dek_nonce=bytes(row.dek_nonce),
    )
    allow_insecure = runtime.settings.allow_insecure_upstream
    with _oidc_client() as client:
        try:
            provider = oidc.discover(
                client, row.issuer, allow_insecure=allow_insecure, resolve=runtime.resolve
            )
            id_token = oidc.exchange(
                client,
                provider,
                client_id=row.client_id,
                client_secret=secret.reveal(),
                code=code,
                verifier=verifier,
                redirect_uri=redirect_uri,
                allow_insecure=allow_insecure,
                resolve=runtime.resolve,
            )
            claims = oidc.verify_id_token(
                client,
                provider,
                id_token,
                client_id=row.client_id,
                nonce=nonce,
                now=int(_now().timestamp()),
                allow_insecure=allow_insecure,
                resolve=runtime.resolve,
            )
        except oidc.OidcError as err:
            raise HTTPException(status_code=401, detail=err.code) from err
    user = _oidc_user(db, row.org_id, _oidc_email(claims), claims)
    if user.disabled_at is not None:
        raise HTTPException(status_code=403, detail="user_disabled")
    cookie, digest = new_session_cookie()
    csrf = new_csrf()
    now = _now()
    db.add(
        SessionRow(
            id=uuid7(),
            user_id=user.id,
            token_hash=digest,
            csrf_token=csrf,
            last_seen_at=now,
            absolute_expires_at=now + timedelta(days=7),
            created_at=now,
            ip=_ip(request),
            user_agent=request.headers.get("user-agent"),
        )
    )
    record(
        db,
        action="session.login",
        org_id=row.org_id,
        actor_user_id=user.id,
        target_type="user",
        target_id=str(user.id),
        ip=_ip(request),
        extra={"method": "oidc", "issuer": provider.issuer},
    )
    response = RedirectResponse("/", status_code=302)
    _cookies(response, request, cookie, csrf)
    return response


@router.get("/me")
def me(actor: Actor = Depends(require_actor), db: Session = Depends(get_db)):
    if actor.kind != "user" or actor.user_id is None:
        raise HTTPException(status_code=403, detail="forbidden")
    user = db.get(User, actor.user_id)
    if user is None:
        raise HTTPException(status_code=401, detail="unauthorized")
    return {
        "id": str(user.id),
        "email": user.email,
        "name": user.name,
        "must_change_password": user.must_change_password,
        "org_memberships": [
            {"org_id": str(org_id), "role": role} for org_id, role in actor.org_roles.items()
        ],
        "team_memberships": [
            {"team_id": str(team_id), "role": role} for team_id, role in actor.team_roles.items()
        ],
    }


@router.post("/me/password")
def change_password(
    body: PasswordBody,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    if actor.user_id is None:
        _forbid()
    if len(body.new_password) < 12:
        raise HTTPException(status_code=422, detail="password")
    user = db.get(User, actor.user_id)
    current_ok = user is not None and user.password_hash and verify_password(
        user.password_hash, body.current_password
    )
    if not current_ok:
        raise HTTPException(status_code=401, detail="invalid_credentials")
    user.password_hash = hash_password(body.new_password)
    user.must_change_password = False
    org_id = next(iter(actor.org_roles), None)
    if org_id is not None:
        _audit(
            db,
            request,
            actor,
            action="user.password",
            org_id=org_id,
            target_type="user",
            target_id=str(user.id),
        )
    return {"must_change_password": False}


@router.get("/orgs")
def list_orgs(actor: Actor = Depends(require_actor), db: Session = Depends(get_db)):
    if not actor.org_roles:
        return []
    rows = db.scalars(select(Organization).where(Organization.id.in_(actor.org_roles))).all()
    return [_org_json(org) for org in rows if allows(actor, "org.read", org.id, None, None)]


@router.patch("/orgs/{org_id}")
def patch_org(
    org_id: uuid.UUID,
    body: OrgPatch,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    org = _org(db, actor, org_id, "org.update")
    if body.name is not None:
        org.name = body.name
    if body.request_body_retention is not None:
        org.request_body_retention = body.request_body_retention
    if body.sso_required is not None:
        if body.sso_required and not _has_idp(db, org.id):
            raise HTTPException(status_code=409, detail="idp_required")
        org.sso_required = body.sso_required
    org.updated_at = _now()
    _audit(
        db,
        request,
        actor,
        action="org.update",
        org_id=org.id,
        target_type="organization",
        target_id=str(org.id),
        bump=True,
    )
    return _org_json(org)


@router.delete("/orgs/{org_id}", status_code=204)
def delete_org(
    org_id: uuid.UUID,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    org = _org(db, actor, org_id, "org.delete")
    _audit(
        db,
        request,
        actor,
        action="org.delete",
        org_id=org.id,
        target_type="organization",
        target_id=str(org.id),
        bump=True,
    )
    project_ids = list(db.scalars(select(Project.id).where(Project.org_id == org.id)))
    team_ids = list(db.scalars(select(Team.id).where(Team.org_id == org.id)))
    key_ids = [
        b64_encode(bytes(value))
        for value in db.scalars(select(VirtualKey.id).where(VirtualKey.org_id == org.id))
    ]
    if project_ids:
        policy_ids = list(
            db.scalars(select(RoutePolicy.id).where(RoutePolicy.project_id.in_(project_ids)))
        )
        if policy_ids:
            db.execute(delete(RoutePolicyTarget).where(RoutePolicyTarget.policy_id.in_(policy_ids)))
            db.execute(delete(RoutePolicy).where(RoutePolicy.id.in_(policy_ids)))
        db.execute(delete(VirtualKey).where(VirtualKey.org_id == org.id))
        db.execute(delete(Project).where(Project.id.in_(project_ids)))
    db.execute(delete(Invitation).where(Invitation.org_id == org.id))
    if team_ids:
        db.execute(delete(TeamMembership).where(TeamMembership.team_id.in_(team_ids)))
        db.execute(delete(Team).where(Team.id.in_(team_ids)))
    db.execute(delete(Deployment).where(Deployment.org_id == org.id))
    db.execute(delete(ProviderCredential).where(ProviderCredential.org_id == org.id))
    db.execute(delete(IdentityProvider).where(IdentityProvider.org_id == org.id))
    db.execute(delete(AdminKey).where(AdminKey.org_id == org.id))
    db.execute(delete(OrgMembership).where(OrgMembership.org_id == org.id))
    scope_ids = [
        str(org.id),
        *[str(item) for item in team_ids],
        *[str(item) for item in project_ids],
        *key_ids,
    ]
    if scope_ids:
        db.execute(delete(BudgetPolicy).where(BudgetPolicy.scope_id.in_(scope_ids)))
        db.execute(delete(RateLimitPolicy).where(RateLimitPolicy.scope_id.in_(scope_ids)))
    db.delete(org)
    return Response(status_code=204)


@router.get("/orgs/{org_id}/teams")
def list_teams(
    org_id: uuid.UUID, actor: Actor = Depends(require_actor), db: Session = Depends(get_db)
):
    _org(db, actor, org_id, "team.read", any_team=True)
    rows = db.scalars(select(Team).where(Team.org_id == org_id)).all()
    visible = [team for team in rows if allows(actor, "team.read", team.org_id, team.id, None)]
    return [{"id": str(team.id), "name": team.name, "slug": team.slug} for team in visible]


@router.post("/orgs/{org_id}/teams", status_code=201)
def create_team(
    org_id: uuid.UUID,
    body: TeamCreate,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    _org(db, actor, org_id, "team.create")
    team = Team(id=uuid7(), org_id=org_id, name=body.name, slug=_slug(body.slug), created_at=_now())
    db.add(team)
    _flush(db)
    _audit(
        db,
        request,
        actor,
        action="team.create",
        org_id=org_id,
        target_type="team",
        target_id=str(team.id),
        bump=True,
    )
    return {"id": str(team.id), "name": team.name, "slug": team.slug}


@router.patch("/teams/{team_id}")
def patch_team(
    team_id: uuid.UUID,
    body: NameBody,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    team = _team(db, actor, team_id, "team.update")
    team.name = body.name
    _audit(
        db,
        request,
        actor,
        action="team.update",
        org_id=team.org_id,
        target_type="team",
        target_id=str(team.id),
        bump=True,
    )
    return {"id": str(team.id), "name": team.name, "slug": team.slug}


@router.delete("/teams/{team_id}", status_code=204)
def delete_team(
    team_id: uuid.UUID,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    team = _team(db, actor, team_id, "team.delete")
    if db.scalar(select(func.count()).select_from(Project).where(Project.team_id == team.id)):
        raise HTTPException(status_code=409, detail="projects_remain")
    _audit(
        db,
        request,
        actor,
        action="team.delete",
        org_id=team.org_id,
        target_type="team",
        target_id=str(team.id),
        bump=True,
    )
    db.execute(delete(TeamMembership).where(TeamMembership.team_id == team.id))
    db.execute(delete(Invitation).where(Invitation.team_id == team.id))
    db.delete(team)
    return Response(status_code=204)


def _member_json(db: Session, membership: TeamMembership) -> dict:
    user = db.get(User, membership.user_id)
    return {
        "user_id": str(membership.user_id),
        "email": user.email if user is not None else "",
        "role": membership.role,
    }


@router.get("/teams/{team_id}/members")
def list_members(
    team_id: uuid.UUID, actor: Actor = Depends(require_actor), db: Session = Depends(get_db)
):
    team = _team(db, actor, team_id, "team.read")
    rows = db.scalars(select(TeamMembership).where(TeamMembership.team_id == team.id)).all()
    return [_member_json(db, row) for row in rows]


@router.post("/teams/{team_id}/members")
def add_member(
    team_id: uuid.UUID,
    body: MemberWrite,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    team = _team(db, actor, team_id, "team.member.manage")
    if db.get(OrgMembership, (team.org_id, body.user_id)) is None:
        _forbid()
    row = db.get(TeamMembership, (team.id, body.user_id))
    if row is None:
        row = TeamMembership(
            team_id=team.id, user_id=body.user_id, role=body.role, created_at=_now()
        )
        db.add(row)
    else:
        row.role = body.role
    _flush(db)
    _audit(
        db,
        request,
        actor,
        action="team.member.write",
        org_id=team.org_id,
        target_type="team_membership",
        target_id=str(body.user_id),
    )
    return _member_json(db, row)


@router.patch("/teams/{team_id}/members/{user_id}")
def patch_member(
    team_id: uuid.UUID,
    user_id: uuid.UUID,
    body: MemberPatch,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    team = _team(db, actor, team_id, "team.member.manage")
    row = db.get(TeamMembership, (team.id, user_id))
    if row is None:
        _forbid()
    row.role = body.role
    _audit(
        db,
        request,
        actor,
        action="team.member.write",
        org_id=team.org_id,
        target_type="team_membership",
        target_id=str(user_id),
    )
    return _member_json(db, row)


@router.delete("/teams/{team_id}/members/{user_id}", status_code=204)
def delete_member(
    team_id: uuid.UUID,
    user_id: uuid.UUID,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    team = _team(db, actor, team_id, "team.member.manage")
    row = db.get(TeamMembership, (team.id, user_id))
    if row is None:
        _forbid()
    _audit(
        db,
        request,
        actor,
        action="team.member.delete",
        org_id=team.org_id,
        target_type="team_membership",
        target_id=str(user_id),
    )
    db.delete(row)
    return Response(status_code=204)


@router.post("/orgs/{org_id}/invitations", status_code=201)
def create_invitation(
    org_id: uuid.UUID,
    body: InvitationCreate,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    _org(db, actor, org_id, "invitation.create", any_team=True)
    if body.team_id is not None:
        team = db.get(Team, body.team_id)
        if team is None or team.org_id != org_id:
            _forbid()
        _need(actor, "invitation.create", org_id, team.id)
    org_role = actor.org_roles.get(org_id)
    if actor.kind != "admin_key" and org_role not in {"owner", "admin"}:
        if body.org_role != "member" or body.team_id is None:
            _forbid()
        if actor.team_roles.get(body.team_id) != "team_admin":
            _forbid()
    token, digest = new_invite_token()
    now = _now()
    row = Invitation(
        id=uuid7(),
        org_id=org_id,
        email=body.email.strip().lower(),
        org_role=body.org_role,
        team_id=body.team_id,
        team_role=body.team_role,
        token_hash=digest,
        expires_at=now + timedelta(days=7),
        accepted_at=None,
        created_by=_created_by(actor),
        created_at=now,
    )
    db.add(row)
    _flush(db)
    _audit(
        db,
        request,
        actor,
        action="invitation.create",
        org_id=org_id,
        target_type="invitation",
        target_id=str(row.id),
    )
    return {
        "id": str(row.id),
        "email": row.email,
        "expires_at": _iso(row.expires_at),
        "token": token,
    }


@router.delete("/invitations/{invitation_id}", status_code=204)
def delete_invitation(
    invitation_id: uuid.UUID,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    row = db.get(Invitation, invitation_id)
    if row is None:
        _forbid()
    if row.team_id is None:
        _need(actor, "invitation.create", row.org_id)
    else:
        _need(actor, "invitation.create", row.org_id, row.team_id)
    _audit(
        db,
        request,
        actor,
        action="invitation.delete",
        org_id=row.org_id,
        target_type="invitation",
        target_id=str(row.id),
    )
    db.delete(row)
    return Response(status_code=204)


@router.post("/invitations/{invitation_id}/accept")
def accept_invitation(
    invitation_id: uuid.UUID,
    body: InvitationAccept,
    request: Request,
    db: Session = Depends(get_db),
):
    raw = decode_invite_token(body.token)
    digest = sha256(raw) if raw is not None else sha256(b"\x00" * 32)
    row = db.get(Invitation, invitation_id)
    stored = bytes(row.token_hash) if row is not None else b"\x00" * 32
    now = _now()
    invalid = (
        row is None
        or raw is None
        or not equal(stored, digest)
        or row.accepted_at is not None
        or row.expires_at <= now
    )
    if invalid:
        raise HTTPException(status_code=400, detail="invitation_invalid")
    if db.scalar(select(User.id).where(User.email == row.email)) is not None:
        raise HTTPException(status_code=409, detail="conflict")
    user = User(
        id=uuid7(),
        email=row.email,
        name=body.name,
        password_hash=hash_password(body.password),
        must_change_password=False,
        disabled_at=None,
        created_at=now,
    )
    db.add(user)
    db.flush()
    db.add(OrgMembership(org_id=row.org_id, user_id=user.id, role=row.org_role, created_at=now))
    if row.team_id is not None and row.team_role is not None:
        db.add(
            TeamMembership(team_id=row.team_id, user_id=user.id, role=row.team_role, created_at=now)
        )
    row.accepted_at = now
    _audit(
        db,
        request,
        None,
        action="invitation.accept",
        org_id=row.org_id,
        target_type="user",
        target_id=str(user.id),
    )
    return {"user_id": str(user.id)}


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


@router.get("/projects/{project_id}/keys")
def list_keys(
    project_id: uuid.UUID, actor: Actor = Depends(require_actor), db: Session = Depends(get_db)
):
    project = _project(db, actor, project_id, "key.read")
    rows = db.scalars(select(VirtualKey).where(VirtualKey.project_id == project.id)).all()
    return [_key_json(key) for key in rows]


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
    return _key_json(key)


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
    return _key_json(key)


@router.get("/search-providers")
def list_search_providers(actor: Actor = Depends(require_actor)):
    del actor
    return engine_catalog()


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


@router.get("/orgs/{org_id}/credentials")
def list_credentials(
    org_id: uuid.UUID, actor: Actor = Depends(require_actor), db: Session = Depends(get_db)
):
    _org(db, actor, org_id, "credential.read", any_team=True)
    rows = db.scalars(select(ProviderCredential).where(ProviderCredential.org_id == org_id)).all()
    return [_credential_json(row) for row in rows]


@router.post("/orgs/{org_id}/credentials", status_code=201)
def create_credential(
    org_id: uuid.UUID,
    body: CredentialCreate,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    _org(db, actor, org_id, "credential.create")
    keys = request.app.state.runtime.keys
    if keys is None:
        raise HTTPException(status_code=503, detail="master_key")
    try:
        search_options: dict[str, str] = {}
        if body.provider == "search":
            if body.search_engine is None:
                raise ProviderInputError("search_engine")
            supplied = body.base_url
            if (
                body.search_engine == "you_com"
                and supplied.strip() == ""
                and body.secret.strip() == ""
            ):
                supplied = "https://api.you.com/v1/agents/search"
            chosen = canonical_search_url(body.search_engine, supplied)
            search_options = validate_search_credential(
                body.search_engine, body.secret, body.search_options
            )
        else:
            if body.search_engine is not None or body.search_options:
                raise ProviderInputError("search_engine")
            chosen = canonical_base_url(
                provider=body.provider,
                base_url=body.base_url,
                gcp_project=body.gcp_project,
                gcp_location=body.gcp_location,
                aws_region=body.aws_region,
                mantle_route=body.mantle_route,
            )
            validate_secret(body.provider, body.secret)
        pinned = normalize_base_url(
            chosen,
            allow_insecure=request.app.state.runtime.settings.allow_insecure_upstream,
            resolve=request.app.state.runtime.resolve,
        )
    except ProviderInputError as err:
        raise HTTPException(status_code=400, detail=err.code) from err
    except SsrfError as err:
        raise HTTPException(status_code=400, detail={"code": err.code}) from err
    credential_id = uuid7()
    ciphertext, nonce, dek_wrapped, dek_nonce = encrypt_provider_secret(
        keys, credential_id=credential_id.bytes, org_id=org_id.bytes, secret=body.secret
    )
    row = ProviderCredential(
        id=credential_id,
        org_id=org_id,
        name=body.name,
        provider=body.provider,
        base_url=pinned.base_url,
        anthropic_version_default=body.anthropic_version_default,
        search_engine=body.search_engine if body.provider == "search" else None,
        search_options=json.dumps(search_options, separators=(",", ":"))
        if body.provider == "search"
        else None,
        ciphertext=ciphertext,
        nonce=nonce,
        dek_wrapped=dek_wrapped,
        dek_nonce=dek_nonce,
        created_at=_now(),
    )
    db.add(row)
    _flush(db)
    _audit(
        db,
        request,
        actor,
        action="credential.create",
        org_id=org_id,
        target_type="credential",
        target_id=str(row.id),
        bump=True,
    )
    return _credential_json(row)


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


@router.delete("/credentials/{credential_id}", status_code=204)
def delete_credential(
    credential_id: uuid.UUID,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
    cascade: bool = Query(default=False),
):
    row = db.get(ProviderCredential, credential_id)
    if row is None:
        _forbid()
    _need(actor, "credential.delete", row.org_id)
    deployments = db.scalars(select(Deployment).where(Deployment.credential_id == row.id)).all()
    if deployments and not cascade:
        raise HTTPException(status_code=409, detail="deployments_remain")
    if deployments:
        _need(actor, "deployment.write", row.org_id)
        for deployment in deployments:
            _drop_routes_for_deployment(db, deployment.id)
            db.delete(deployment)
        db.flush()
    _audit(
        db,
        request,
        actor,
        action="credential.delete",
        org_id=row.org_id,
        target_type="credential",
        target_id=str(row.id),
        bump=True,
        immediate=True,
    )
    db.delete(row)
    return Response(status_code=204)


@router.get("/orgs/{org_id}/deployments")
def list_deployments(
    org_id: uuid.UUID, actor: Actor = Depends(require_actor), db: Session = Depends(get_db)
):
    _org(db, actor, org_id, "deployment.read", any_team=True)
    rows = db.scalars(select(Deployment).where(Deployment.org_id == org_id)).all()
    return [_deployment_json(row) for row in rows]


def _raise_alias(err: AliasError) -> None:
    status = 409 if err.code in {"alias_taken", "alias_linked"} else 400
    raise HTTPException(status_code=status, detail=err.code) from err


def _apply_alias(
    db: Session,
    deployment: Deployment,
    raw: str | None,
    project_id: uuid.UUID | None,
    actor: Actor,
) -> None:
    def ensure(owner: uuid.UUID) -> None:
        _project(db, actor, owner, "policy.write", production="policy.write_production")

    try:
        apply_call_name(db, deployment, raw, project_id, ensure)
    except AliasError as err:
        _raise_alias(err)


def _provider_id_taken(db: Session, deployment: Deployment, provider_model: str) -> bool:
    key = provider_model.casefold()
    rows = db.scalars(select(Deployment).where(Deployment.org_id == deployment.org_id)).all()
    return any(
        row.id != deployment.id and row.alias and row.alias.casefold() == key for row in rows
    )


def _guard_public_name(
    db: Session, project: Project, model: str, target_ids: tuple[uuid.UUID, ...]
) -> None:
    projects = db.scalars(select(Project).where(Project.org_id == project.org_id)).all()
    visible = [item.id for item in projects]
    policies = (
        db.scalars(select(RoutePolicy).where(RoutePolicy.project_id.in_(visible))).all()
        if visible
        else []
    )
    routes = []
    for policy in policies:
        if policy.project_id == project.id and policy.public_model == model:
            continue
        targets = db.scalars(
            select(RoutePolicyTarget)
            .where(RoutePolicyTarget.policy_id == policy.id)
            .order_by(RoutePolicyTarget.position)
        ).all()
        routes.append((policy.public_model, tuple(target.deployment_id for target in targets)))
    aliases = [
        (row.id, row.alias)
        for row in db.scalars(select(Deployment).where(Deployment.org_id == project.org_id)).all()
    ]
    conflict = route_name_conflict(model, target_ids, aliases=aliases, routes=routes)
    if conflict is not None:
        raise HTTPException(status_code=409, detail=conflict)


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
        _apply_alias(db, row, body.alias, body.project_id, actor)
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
    changing_price = "price" in body.model_fields_set and body.price is not None
    if (
        body.enabled is None
        and body.provider_model is None
        and body.capability is None
        and not changing_alias
        and not changing_price
    ):
        raise HTTPException(status_code=400, detail="empty")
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
    if changing_alias:
        _apply_alias(db, row, body.alias, body.project_id, actor)
    elif body.capability is not None and row.alias:
        _apply_alias(db, row, row.alias, None, actor)
    if changing_price:
        credential = db.get(ProviderCredential, row.credential_id)
        if credential is None:
            _forbid()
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


@router.post("/orgs/{org_id}/credentials/{credential_id}/check")
def check_model(
    org_id: uuid.UUID,
    credential_id: uuid.UUID,
    body: ModelCheck,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    _org(db, actor, org_id, "deployment.read", any_team=True)
    credential = db.get(ProviderCredential, credential_id)
    if credential is None or credential.org_id != org_id:
        _forbid()
    keys = request.app.state.runtime.keys
    if keys is None:
        raise HTTPException(status_code=503, detail="master_key")
    secret = decrypt_provider_secret(
        keys,
        credential_id=credential.id.bytes,
        org_id=credential.org_id.bytes,
        ciphertext=bytes(credential.ciphertext),
        nonce=bytes(credential.nonce),
        dek_wrapped=bytes(credential.dek_wrapped),
        dek_nonce=bytes(credential.dek_nonce),
    )
    result = probe_model(
        base_url=credential.base_url,
        secret=secret.reveal(),
        provider=credential.provider,
        anthropic_version=credential.anthropic_version_default,
        model=body.provider_model,
        capability=body.capability,
        allow_insecure=request.app.state.runtime.settings.allow_insecure_upstream,
        resolve=request.app.state.runtime.resolve,
        generate=body.generate,
    )
    return {
        "ok": result.ok,
        "http_status": result.http_status,
        "message": result.message,
        "prompt": result.prompt,
        "reply": result.reply,
        "image": result.image,
        "error": result.error,
    }


@router.post("/orgs/{org_id}/credentials/{credential_id}/search-check")
def check_search(
    org_id: uuid.UUID,
    credential_id: uuid.UUID,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    _org(db, actor, org_id, "deployment.read", any_team=True)
    credential = db.get(ProviderCredential, credential_id)
    if credential is None or credential.org_id != org_id or credential.provider != "search":
        _forbid()
    keys = request.app.state.runtime.keys
    if keys is None:
        raise HTTPException(status_code=503, detail="master_key")
    secret = decrypt_provider_secret(
        keys,
        credential_id=credential.id.bytes,
        org_id=credential.org_id.bytes,
        ciphertext=bytes(credential.ciphertext),
        nonce=bytes(credential.nonce),
        dek_wrapped=bytes(credential.dek_wrapped),
        dek_nonce=bytes(credential.dek_nonce),
    )
    raw_options = credential.search_options or "{}"
    try:
        parsed = json.loads(raw_options)
    except json.JSONDecodeError as err:
        raise HTTPException(status_code=400, detail="search_option") from err
    if not isinstance(parsed, dict) or any(not isinstance(item, str) for item in parsed.values()):
        raise HTTPException(status_code=400, detail="search_option")
    result = probe_search(
        base_url=credential.base_url,
        secret=secret.reveal(),
        engine=credential.search_engine or "",
        options=parsed,
        allow_insecure=request.app.state.runtime.settings.allow_insecure_upstream,
        resolve=request.app.state.runtime.resolve,
    )
    return {
        "ok": result.ok,
        "http_status": result.http_status,
        "message": result.message,
        "reply": result.reply,
    }


@router.get("/orgs/{org_id}/credentials/{credential_id}/models")
def list_credential_models(
    org_id: uuid.UUID,
    credential_id: uuid.UUID,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    _org(db, actor, org_id, "deployment.read", any_team=True)
    credential = db.get(ProviderCredential, credential_id)
    if credential is None or credential.org_id != org_id:
        _forbid()
    keys = request.app.state.runtime.keys
    if keys is None:
        raise HTTPException(status_code=503, detail="master_key")
    secret = decrypt_provider_secret(
        keys,
        credential_id=credential.id.bytes,
        org_id=credential.org_id.bytes,
        ciphertext=bytes(credential.ciphertext),
        nonce=bytes(credential.nonce),
        dek_wrapped=bytes(credential.dek_wrapped),
        dek_nonce=bytes(credential.dek_nonce),
    )
    return list_provider_models(
        provider=credential.provider,
        base_url=credential.base_url,
        secret=secret.reveal(),
        allow_insecure=request.app.state.runtime.settings.allow_insecure_upstream,
        resolve=request.app.state.runtime.resolve,
    )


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
    result = []
    for policy in policies:
        targets = db.scalars(
            select(RoutePolicyTarget).where(RoutePolicyTarget.policy_id == policy.id)
        ).all()
        result.append(_route_json(policy, list(targets)))
    return result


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


def _limit_json(row: RateLimitPolicy) -> dict:
    return {
        "scope_type": row.scope_type,
        "scope_id": row.scope_id,
        "rpm": row.rpm,
        "tpm": row.tpm,
        "max_concurrent": row.max_concurrent,
    }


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


@router.post("/orgs/{org_id}/admin-keys", status_code=201)
def create_admin_key(
    org_id: uuid.UUID,
    body: AdminKeyCreate,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    _org(db, actor, org_id, "admin_key.create")
    key_id, secret = new_id_and_secret()
    row = AdminKey(
        id=key_id,
        org_id=org_id,
        name=body.name,
        secret_hash=sha256(secret),
        expires_at=body.expires_at,
        revoked_at=None,
        created_by=_created_by(actor),
        created_at=_now(),
    )
    db.add(row)
    _flush(db)
    _audit(
        db,
        request,
        actor,
        action="admin_key.create",
        org_id=org_id,
        target_type="admin_key",
        target_id=b64_encode(key_id),
    )
    payload = _admin_json(row, token=format_token(ADMIN_PREFIX, key_id, secret))
    payload.pop("revoked_at", None)
    payload.pop("created_at", None)
    return payload


@router.get("/orgs/{org_id}/admin-keys")
def list_admin_keys(
    org_id: uuid.UUID, actor: Actor = Depends(require_actor), db: Session = Depends(get_db)
):
    _org(db, actor, org_id, "admin_key.create")
    rows = db.scalars(select(AdminKey).where(AdminKey.org_id == org_id)).all()
    return [_admin_json(row) for row in rows]


@router.post("/admin-keys/{key_id}/revoke")
def revoke_admin_key(
    key_id: str,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    raw = b64_decode_path_id(key_id, 16)
    row = db.get(AdminKey, raw) if raw is not None else None
    if row is None:
        _forbid()
    _need(actor, "admin_key.revoke", row.org_id)
    if row.revoked_at is None:
        row.revoked_at = _now()
        _audit(
            db,
            request,
            actor,
            action="admin_key.revoke",
            org_id=row.org_id,
            target_type="admin_key",
            target_id=b64_encode(bytes(row.id)),
        )
    return _admin_json(row)


@router.get("/orgs/{org_id}/usage")
def usage(
    org_id: uuid.UUID,
    project_id: uuid.UUID | None = None,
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
            and allows(actor, "usage.read_cost_only", org_id, team_id, None)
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
    rows = db.execute(
        text(
            "select bucket_start, team_id, project_id, key_id, public_model, capability, "
            "requests, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, "
            f"cost_micro_usd from usage_rollups {scope} order by bucket_start"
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


def _scope_teams(actor: Actor, permission: str, org_id: uuid.UUID) -> list[uuid.UUID]:
    return [
        team_id
        for team_id, org in actor.team_org.items()
        if org == org_id and allows(actor, permission, org_id, team_id, None)
    ]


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


@router.post("/orgs/{org_id}/memberships")
def write_membership(
    org_id: uuid.UUID,
    body: MembershipWrite,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    _org(db, actor, org_id, "membership.manage")
    if actor.kind == "admin_key" and body.role == "owner":
        _forbid()
    if db.get(User, body.user_id) is None:
        raise HTTPException(status_code=404, detail="user")
    _keep_owner(db, org_id, body.user_id, body.role)
    row = db.get(OrgMembership, (org_id, body.user_id))
    if row is None:
        row = OrgMembership(org_id=org_id, user_id=body.user_id, role=body.role, created_at=_now())
        db.add(row)
    else:
        row.role = body.role
    _flush(db)
    _audit(
        db,
        request,
        actor,
        action="membership.write",
        org_id=org_id,
        target_type="org_membership",
        target_id=str(body.user_id),
    )
    return {"user_id": str(body.user_id), "role": body.role}


@router.delete("/orgs/{org_id}/memberships/{user_id}", status_code=204)
def delete_membership(
    org_id: uuid.UUID,
    user_id: uuid.UUID,
    request: Request,
    actor: Actor = Depends(require_actor),
    db: Session = Depends(get_db),
):
    _org(db, actor, org_id, "membership.manage")
    row = db.get(OrgMembership, (org_id, user_id))
    if row is None:
        _forbid()
    _keep_owner(db, org_id, user_id, None)
    _audit(
        db,
        request,
        actor,
        action="membership.delete",
        org_id=org_id,
        target_type="org_membership",
        target_id=str(user_id),
    )
    db.delete(row)
    return Response(status_code=204)
