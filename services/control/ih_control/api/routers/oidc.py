"""Organization identity providers and the OIDC login flow."""

import uuid
from datetime import timedelta

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import RedirectResponse
from sqlalchemy import select
from sqlalchemy.orm import Session

from ih_control.api.deps import get_db, require_actor
from ih_control.api.schemas import (
    IdpPut,
)
from ih_control.api.support import (
    _audit,
    _cookies,
    _flush,
    _idp_json,
    _ip,
    _now,
    _oidc_client,
    _oidc_email,
    _oidc_limited,
    _oidc_user,
    _org,
    _redirect_uri,
)
from ih_control.audit import record
from ih_control.auth import oidc
from ih_control.auth.rbac import Actor
from ih_control.crypto.provider import decrypt_provider_secret, encrypt_provider_secret
from ih_control.db.models import (
    IdentityProvider,
    Organization,
)
from ih_control.db.models import Session as SessionRow
from ih_control.ids import uuid7
from ih_control.ssrf import SsrfError, normalize_base_url
from ih_control.tokens import (
    new_csrf,
    new_session_cookie,
)

router = APIRouter()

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
