"""Provider credentials and model checks."""

import json
import time
import uuid
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from sqlalchemy import select, text
from sqlalchemy.orm import Session

from ih_control.api.deps import get_db, require_actor
from ih_control.api.schemas import (
    CredentialCreate,
    ModelCheck,
)
from ih_control.api.support import (
    _audit,
    _credential_json,
    _drop_routes_for_deployment,
    _flush,
    _forbid,
    _need,
    _now,
    _org,
)
from ih_control.auth.rbac import Actor
from ih_control.crypto.provider import decrypt_provider_secret, encrypt_provider_secret
from ih_control.db.models import (
    Deployment,
    ProviderCredential,
)
from ih_control.ids import uuid7
from ih_control.providers.catalog import (
    ProviderInputError,
    canonical_base_url,
    canonical_search_url,
    validate_search_credential,
    validate_secret,
)
from ih_control.providers.catalog_list import list_provider_models
from ih_control.providers.check import ProbeResult, probe_model
from ih_control.providers.search import engine_catalog
from ih_control.providers.search_probe import probe_search
from ih_control.ssrf import SsrfError, normalize_base_url
from ih_control.usage.partitions import ensure_partitions

router = APIRouter()

# A console check has no virtual key. The metadata row still needs the column.
_NO_KEY = b"\x00" * 16


def _check_route(capability: str, generate: bool) -> str:
    if capability == "image.generate" and generate:
        return "/v1/images/generations"
    if capability == "text.embeddings":
        return "/v1/embeddings"
    if capability in {"text.chat", "text.completions"}:
        return "/v1/chat/completions"
    return "/v1/models"


def _check_error_code(result: ProbeResult) -> str | None:
    if result.ok:
        return None
    if result.http_status >= 400:
        return f"upstream_{result.http_status}"
    if result.http_status == 0:
        return "provider_unreachable"
    return "model_check_failed"


def _check_projects(
    db: Session,
    org_id: uuid.UUID,
    credential_id: uuid.UUID,
    model: str,
    capability: str,
):
    routed = (
        db.execute(
            text(
                "select distinct p.id as project_id, p.team_id as team_id "
                "from deployments d "
                "join route_policy_targets t on t.deployment_id = d.id "
                "join route_policies r on r.id = t.policy_id "
                "join projects p on p.id = r.project_id and p.org_id = d.org_id "
                "where d.org_id = :org and d.credential_id = :credential "
                "and d.provider_model = :model and d.capability = :capability "
                "order by p.id"
            ),
            {
                "org": org_id,
                "credential": credential_id,
                "model": model,
                "capability": capability,
            },
        )
        .mappings()
        .all()
    )
    if routed:
        return routed
    return (
        db.execute(
            text(
                "select id as project_id, team_id from projects "
                "where org_id = :org order by created_at, id limit 1"
            ),
            {"org": org_id},
        )
        .mappings()
        .all()
    )


def _record_model_check(
    db: Session,
    *,
    org_id: uuid.UUID,
    credential: ProviderCredential,
    model: str,
    capability: str,
    generate: bool,
    result: ProbeResult,
    latency_ms: int,
) -> None:
    """One metadata row per project that routes this model, with no prompt or reply."""
    projects = _check_projects(db, org_id, credential.id, model, capability)
    if not projects:
        return
    now = datetime.now(UTC)
    protocol = "anthropic" if credential.provider.startswith("anthropic") else "openai"
    http_status = result.http_status if result.http_status else None
    rows = [
        {
            "created_at": now,
            "request_id": uuid7(),
            "org": org_id,
            "team": project["team_id"],
            "project": project["project_id"],
            "key": _NO_KEY,
            "protocol": protocol,
            "route": _check_route(capability, generate),
            "model": model,
            "status": "ok" if result.ok else "error",
            "http_status": http_status,
            "latency_ms": latency_ms,
            "error_code": _check_error_code(result),
        }
        for project in projects
    ]
    try:
        with db.begin_nested():
            ensure_partitions(db.connection(), now.date())
            db.execute(
                text(
                    "insert into request_metadata (created_at, request_id, org_id, team_id, "
                    "project_id, key_id, protocol, route, public_model, status, http_status, "
                    "latency_ms, ttfb_ms, stream, error_code, body_object_key) values "
                    "(:created_at, :request_id, :org, :team, :project, :key, :protocol, "
                    ":route, :model, :status, :http_status, :latency_ms, :latency_ms, false, "
                    ":error_code, null)"
                ),
                rows,
            )
    except Exception as err:
        print(
            json.dumps(
                {"event": "model_check_metadata", "stored": False, "error": type(err).__name__},
                separators=(",", ":"),
            ),
            flush=True,
        )


@router.get("/search-providers")
def list_search_providers(actor: Actor = Depends(require_actor)):
    del actor
    return engine_catalog()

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
    started = time.perf_counter()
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
    latency_ms = min(int((time.perf_counter() - started) * 1000), 2_147_483_647)
    _record_model_check(
        db,
        org_id=org_id,
        credential=credential,
        model=body.provider_model,
        capability=body.capability,
        generate=body.generate,
        result=result,
        latency_ms=latency_ms,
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
