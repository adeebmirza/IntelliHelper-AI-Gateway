"""Compile committed rows into a snapshot document.

Provider secrets are decrypted into `ProviderSecret` and revealed only when the
JSON document is built. Cross-family routes fail the compile and publish nothing.
"""

import json
import uuid
from datetime import UTC, datetime

from jsonschema import Draft7Validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from ih_control.clock import iso_z as _iso
from ih_control.crypto.provider import LocalMasterKey, decrypt_provider_secret
from ih_control.db.models import (
    BudgetPolicy,
    Deployment,
    Organization,
    Price,
    Project,
    ProviderCredential,
    RateLimitPolicy,
    RoutePolicy,
    RoutePolicyTarget,
    Team,
    VirtualKey,
    VirtualKeyProject,
)
from ih_control.providers.catalog import ProviderInputError, protocol_family
from ih_control.snapshot.models import Snapshot
from ih_control.ssrf import SsrfError, normalize_base_url
from ih_control.tokens import b64_encode

ADAPTERS = {"text.chat", "text.embeddings", "text.count_tokens", "search.query"}
# A catalog row may name a reserved capability. The gateway answers such a path
# with 501 before any adapter, so the row is inert until an adapter lands.
RESERVED = {
    "image.generate",
    "image.edit",
    "video.generate",
    "vision.ocr",
    "audio.transcribe",
    "audio.speech",
}
CATALOG = ADAPTERS | RESERVED
_SCHEMA: Draft7Validator | None = None


class CompileError(Exception):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


def _schema(path) -> Draft7Validator:
    global _SCHEMA
    if _SCHEMA is None:
        document = json.loads(path.read_text(encoding="utf-8"))
        _SCHEMA = Draft7Validator(document, format_checker=Draft7Validator.FORMAT_CHECKER)
    return _SCHEMA


def _search_options(raw: str | None) -> dict[str, str]:
    if not raw:
        return {}
    parsed = json.loads(raw)
    if not isinstance(parsed, dict):
        raise CompileError("search_option")
    cleaned: dict[str, str] = {}
    for key, value in parsed.items():
        if not isinstance(key, str) or not isinstance(value, str):
            raise CompileError("search_option")
        cleaned[key] = value
    return cleaned


def _family(provider: str) -> str:
    try:
        return protocol_family(provider)
    except ProviderInputError as err:
        raise CompileError(err.code) from err


def _prefix(environment: str) -> str:
    if environment == "production":
        return "ihk_live_"
    if environment == "development":
        return "ihk_test_"
    raise CompileError("environment")


def compile_snapshot(
    db: Session,
    *,
    revision: int,
    keys: LocalMasterKey,
    allow_insecure: bool,
    resolve,
    schema_path,
) -> Snapshot:
    orgs = db.scalars(select(Organization).order_by(Organization.id)).all()
    teams = db.scalars(select(Team).order_by(Team.id)).all()
    projects = db.scalars(select(Project).order_by(Project.id)).all()
    project_by_id = {project.id: project for project in projects}
    virtual_keys = db.scalars(
        select(VirtualKey).where(VirtualKey.revoked_at.is_(None)).order_by(VirtualKey.created_at)
    ).all()
    credentials = db.scalars(select(ProviderCredential).order_by(ProviderCredential.id)).all()
    deployments = db.scalars(
        select(Deployment).where(Deployment.enabled.is_(True)).order_by(Deployment.id)
    ).all()
    policies = db.scalars(select(RoutePolicy).order_by(RoutePolicy.public_model)).all()
    targets = db.scalars(select(RoutePolicyTarget).order_by(RoutePolicyTarget.position)).all()
    budgets = db.scalars(select(BudgetPolicy)).all()
    rates = db.scalars(select(RateLimitPolicy)).all()
    prices = db.scalars(select(Price)).all()

    credential_by_id = {row.id: row for row in credentials}
    deployment_by_id = {row.id: row for row in deployments}
    targets_by_policy: dict[uuid.UUID, list[RoutePolicyTarget]] = {}
    for target in targets:
        targets_by_policy.setdefault(target.policy_id, []).append(target)

    compiled_credentials = []
    for row in credentials:
        secret = decrypt_provider_secret(
            keys,
            credential_id=row.id.bytes,
            org_id=row.org_id.bytes,
            ciphertext=bytes(row.ciphertext),
            nonce=bytes(row.nonce),
            dek_wrapped=bytes(row.dek_wrapped),
            dek_nonce=bytes(row.dek_nonce),
        )
        try:
            pinned = normalize_base_url(
                row.base_url, allow_insecure=allow_insecure, resolve=resolve
            )
        except SsrfError as err:
            raise CompileError(err.code) from err
        compiled_credentials.append(
            {
                "id": str(row.id),
                "org_id": str(row.org_id),
                "provider": row.provider,
                "base_url": pinned.base_url,
                "server_name": pinned.server_name,
                "pinned_addr": pinned.pinned_addr,
                "secret": secret.reveal(),
                "anthropic_version_default": row.anthropic_version_default,
                "search_engine": row.search_engine,
                "search_options": _search_options(row.search_options),
            }
        )

    grants: dict[bytes, list[uuid.UUID]] = {}
    for grant in db.scalars(
        select(VirtualKeyProject).order_by(VirtualKeyProject.position, VirtualKeyProject.project_id)
    ).all():
        grants.setdefault(bytes(grant.key_id), []).append(grant.project_id)

    compiled_keys = []
    for key in virtual_keys:
        project = project_by_id.get(key.project_id)
        if project is None or project.org_id != key.org_id or project.team_id != key.team_id:
            raise CompileError("scope")
        expected = _prefix(project.environment)
        if key.key_prefix != expected:
            raise CompileError("prefix")
        granted = grants.get(bytes(key.id))
        if not granted or granted[0] != key.project_id:
            raise CompileError("scope")
        compiled_project_ids: list[str] = []
        for project_id in granted:
            granted_project = project_by_id.get(project_id)
            if granted_project is None or granted_project.org_id != key.org_id:
                raise CompileError("scope")
            if key.key_prefix != _prefix(granted_project.environment):
                raise CompileError("prefix")
            compiled_project_ids.append(str(project_id))
        secret_hash = bytes(key.secret_hash)
        if len(secret_hash) != 32:
            raise CompileError("secret_hash")
        allow = None if key.model_allowlist is None else list(key.model_allowlist)
        compiled_keys.append(
            {
                "key_id_b64": b64_encode(bytes(key.id)),
                "org_id": str(key.org_id),
                "team_id": str(key.team_id),
                "project_id": str(key.project_id),
                "project_ids": compiled_project_ids,
                "prefix": key.key_prefix,
                "secret_hash_b64": b64_encode(secret_hash),
                "model_allowlist": allow,
                "expires_at": _iso(key.expires_at),
            }
        )

    compiled_deployments = []
    families: dict[uuid.UUID, str] = {}
    for row in deployments:
        credential = credential_by_id.get(row.credential_id)
        if credential is None or credential.org_id != row.org_id:
            raise CompileError("deployment")
        family = _family(credential.provider)
        families[row.id] = family
        compiled_deployments.append(
            {
                "id": str(row.id),
                "org_id": str(row.org_id),
                "credential_id": str(row.credential_id),
                "provider_model": row.provider_model,
                "capability": row.capability,
                "family": family,
            }
        )

    compiled_routes = []
    for policy in policies:
        project = project_by_id.get(policy.project_id)
        if project is None:
            raise CompileError("route")
        if policy.capability not in CATALOG:
            raise CompileError("capability")
        rows = targets_by_policy.get(policy.id, [])
        if not rows:
            raise CompileError("targets")
        route_family = None
        compiled_targets = []
        for target in rows:
            deployment = deployment_by_id.get(target.deployment_id)
            if deployment is None or deployment.org_id != project.org_id:
                raise CompileError("target")
            if deployment.capability != policy.capability:
                raise CompileError("capability")
            family = families[deployment.id]
            if route_family is None:
                route_family = family
            elif family != route_family:
                raise CompileError("family")
            compiled_targets.append(
                {
                    "position": target.position,
                    "deployment_id": str(target.deployment_id),
                    "weight": target.weight,
                }
            )
        compiled_routes.append(
            {
                "project_id": str(policy.project_id),
                "public_model": policy.public_model,
                "capability": policy.capability,
                "strategy": policy.strategy,
                "max_attempts": policy.max_attempts,
                "per_try_timeout_ms": policy.per_try_timeout_ms,
                "total_timeout_ms": policy.total_timeout_ms,
                "targets": compiled_targets,
            }
        )

    limits: dict[tuple[str, str], dict] = {}

    def slot(scope_type: str, scope_id: str) -> dict:
        return limits.setdefault(
            (scope_type, scope_id),
            {
                "scope_type": scope_type,
                "scope_id": scope_id,
                "rpm": None,
                "tpm": None,
                "max_concurrent": None,
                "budget_day_micro_usd": None,
                "budget_month_micro_usd": None,
            },
        )

    for rate in rates:
        item = slot(rate.scope_type, rate.scope_id)
        item["rpm"] = rate.rpm
        item["tpm"] = rate.tpm
        item["max_concurrent"] = rate.max_concurrent
    for budget in budgets:
        item = slot(budget.scope_type, budget.scope_id)
        if budget.period == "day":
            item["budget_day_micro_usd"] = budget.amount_micro_usd
        else:
            item["budget_month_micro_usd"] = budget.amount_micro_usd

    today = datetime.now(UTC).date()
    chosen: dict[tuple[str, str, str], Price] = {}
    for price in prices:
        if price.effective_from > today:
            continue
        identity = (price.provider, price.provider_model, price.capability)
        current = chosen.get(identity)
        if current is None or price.effective_from >= current.effective_from:
            chosen[identity] = price
    compiled_prices = [
        {
            "provider": price.provider,
            "provider_model": price.provider_model,
            "capability": price.capability,
            "input_micro_usd_per_mtok": price.input_micro_usd_per_mtok,
            "output_micro_usd_per_mtok": price.output_micro_usd_per_mtok,
            "cache_read_micro_usd_per_mtok": price.cache_read_micro_usd_per_mtok,
            "cache_write_micro_usd_per_mtok": price.cache_write_micro_usd_per_mtok,
        }
        for price in sorted(chosen.values(), key=lambda row: (row.provider, row.provider_model))
    ]

    payload = {
        "schema_major": 1,
        "schema_minor": 0,
        "revision": revision,
        "compiled_at": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "organizations": [
            {
                "id": str(org.id),
                "request_body_retention": org.request_body_retention,
            }
            for org in orgs
        ],
        "teams": [{"id": str(team.id), "org_id": str(team.org_id)} for team in teams],
        "projects": [
            {
                "id": str(project.id),
                "org_id": str(project.org_id),
                "team_id": str(project.team_id),
                "environment": project.environment,
                "ip_allowlist": [str(item) for item in (project.ip_allowlist or [])],
            }
            for project in projects
        ],
        "keys": compiled_keys,
        "credentials": compiled_credentials,
        "deployments": compiled_deployments,
        "routes": compiled_routes,
        "limits": [limits[key] for key in sorted(limits)],
        "prices": compiled_prices,
    }
    snapshot = Snapshot.model_validate(payload)
    rendered = json.loads(snapshot.model_dump_json())
    _schema(schema_path).validate(rendered)
    return snapshot
