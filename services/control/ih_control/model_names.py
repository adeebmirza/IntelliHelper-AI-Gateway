"""A call name is the model string an app sends. It belongs to one deployment."""

import uuid
from collections.abc import Callable

from sqlalchemy import delete, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ih_control.db.models import Deployment, Project, RoutePolicy, RoutePolicyTarget
from ih_control.ids import uuid7
from ih_control.snapshot.compile import CATALOG


class AliasError(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def normalize_call_name(value: str) -> str:
    name = " ".join(value.split())
    if not name or len(name) > 200:
        raise AliasError("alias")
    if any(ord(char) < 32 or char in "/\\?#%" for char in name):
        raise AliasError("alias")
    return name


def lock_call_names(db: Session, org_id: uuid.UUID) -> None:
    """One call-name claim at a time for this organization, until the transaction ends."""
    db.execute(
        text("select pg_advisory_xact_lock(hashtextextended(:scope, 0))"),
        {"scope": f"ih-call-name:{org_id}"},
    )


def _named_aliases(aliases: list[tuple[uuid.UUID, str | None]]) -> dict[uuid.UUID, str]:
    return {deployment_id: alias for deployment_id, alias in aliases if alias}


def _keeps_owner(
    targets: tuple[uuid.UUID, ...],
    owner_id: uuid.UUID,
    name: str,
    named: dict[uuid.UUID, str],
) -> bool:
    """True when every target is the call-name owner or a model with no call name of its own."""
    if owner_id not in targets:
        return False
    key = name.casefold()
    for deployment_id in targets:
        alias = named.get(deployment_id)
        if alias is not None and alias.casefold() != key:
            return False
    return True


def route_name_conflict(
    name: str,
    target_ids: tuple[uuid.UUID, ...],
    *,
    aliases: list[tuple[uuid.UUID, str | None]],
    routes: list[tuple[str, tuple[uuid.UUID, ...]]],
) -> str | None:
    """Return an error code when `name` would point at the wrong model."""
    key = name.casefold()
    owners: list[tuple[uuid.UUID, str]] = []
    for deployment_id, alias in aliases:
        if not alias:
            continue
        if alias.casefold() != key:
            if deployment_id in target_ids:
                return "alias_linked"
            continue
        owners.append((deployment_id, alias))
    if len(owners) > 1:
        return "alias_taken"
    owner_id = None
    if len(owners) == 1:
        owner_id, alias = owners[0]
        # The call name can try extra models that do not have their own name.
        if name != alias or owner_id not in target_ids:
            return "alias_taken"
    named = _named_aliases(aliases)
    for public_model, targets in routes:
        if public_model.casefold() != key:
            continue
        if public_model != name:
            return "alias_taken"
        if targets == target_ids:
            continue
        if (
            owner_id is not None
            and _keeps_owner(targets, owner_id, name, named)
            and _keeps_owner(target_ids, owner_id, name, named)
        ):
            continue
        return "alias_taken"
    return None


def claim_conflict(
    name: str,
    deployment_id: uuid.UUID,
    *,
    aliases: list[tuple[uuid.UUID, str | None]],
    provider_models: list[tuple[uuid.UUID, str]],
    routes: list[tuple[str, tuple[uuid.UUID, ...]]],
) -> str | None:
    claimed = [(dep_id, name if dep_id == deployment_id else alias) for dep_id, alias in aliases]
    conflict = route_name_conflict(name, (deployment_id,), aliases=claimed, routes=routes)
    if conflict is not None:
        return conflict
    key = name.casefold()
    for dep_id, provider_model in provider_models:
        if dep_id != deployment_id and provider_model.casefold() == key:
            return "alias_taken"
    return None


def targets_by_policy(
    db: Session, policy_ids: list[uuid.UUID]
) -> dict[uuid.UUID, list[RoutePolicyTarget]]:
    if not policy_ids:
        return {}
    rows = db.scalars(
        select(RoutePolicyTarget)
        .where(RoutePolicyTarget.policy_id.in_(policy_ids))
        .order_by(RoutePolicyTarget.policy_id, RoutePolicyTarget.position)
    ).all()
    grouped: dict[uuid.UUID, list[RoutePolicyTarget]] = {}
    for row in rows:
        grouped.setdefault(row.policy_id, []).append(row)
    return grouped


def _targets_of(db: Session, policy_id: uuid.UUID) -> list[RoutePolicyTarget]:
    return targets_by_policy(db, [policy_id]).get(policy_id, [])


def _delete_policy(db: Session, policy: RoutePolicy) -> None:
    db.execute(delete(RoutePolicyTarget).where(RoutePolicyTarget.policy_id == policy.id))
    db.delete(policy)
    db.flush()


def apply_call_name(
    db: Session,
    deployment: Deployment,
    raw: str | None,
    publish_to: list[uuid.UUID] | None,
    ensure_project: Callable[[uuid.UUID], None],
) -> None:
    """Give this deployment one call name, or clear it back to the provider id.

    `publish_to` is the projects that should answer this name. None means this
    call is not changing that set. An empty list saves the name and publishes
    it nowhere. Other routes stop targeting the deployment, so the name cannot
    also reach a second model and this model cannot also answer under a second name.
    """
    name = None if raw is None or not raw.strip() else normalize_call_name(raw)
    if deployment.capability not in CATALOG:
        raise AliasError("capability")
    lock_call_names(db, deployment.org_id)

    projects = db.scalars(select(Project).where(Project.org_id == deployment.org_id)).all()
    org_project_ids = {project.id for project in projects}
    policies = []
    if org_project_ids:
        policies = list(
            db.scalars(select(RoutePolicy).where(RoutePolicy.project_id.in_(org_project_ids))).all()
        )
    grouped = targets_by_policy(db, [policy.id for policy in policies])
    for policy in policies:
        grouped.setdefault(policy.id, [])
    deployments = db.scalars(select(Deployment).where(Deployment.org_id == deployment.org_id)).all()
    aliases = [(row.id, row.alias) for row in deployments]
    provider_models = [(row.id, row.provider_model) for row in deployments]
    route_rows = [
        (policy.public_model, tuple(target.deployment_id for target in grouped[policy.id]))
        for policy in policies
    ]

    exclusive = [
        policy
        for policy in policies
        if tuple(target.deployment_id for target in grouped[policy.id]) == (deployment.id,)
    ]
    if name is None or publish_to is None:
        touched = {policy.project_id for policy in exclusive}
    else:
        if any(project not in org_project_ids for project in publish_to):
            raise AliasError("project")
        touched = set(publish_to)
    if name is not None:
        conflict = claim_conflict(
            name,
            deployment.id,
            aliases=aliases,
            provider_models=provider_models,
            routes=[
                (public_model, targets)
                for public_model, targets in route_rows
                if targets != (deployment.id,)
            ],
        )
        if conflict is not None:
            raise AliasError(conflict)
    elif exclusive:
        conflict = claim_conflict(
            deployment.provider_model,
            deployment.id,
            aliases=[
                (dep_id, None if dep_id == deployment.id else alias) for dep_id, alias in aliases
            ],
            provider_models=provider_models,
            routes=[
                (public_model, targets)
                for public_model, targets in route_rows
                if targets != (deployment.id,)
            ],
        )
        if conflict is not None:
            raise AliasError(conflict)

    for project in touched:
        ensure_project(project)

    preserved = exclusive[0] if exclusive else None
    strategy = preserved.strategy if preserved is not None else "priority"
    max_attempts = preserved.max_attempts if preserved is not None else 2
    per_try_timeout_ms = preserved.per_try_timeout_ms if preserved is not None else 30_000
    total_timeout_ms = preserved.total_timeout_ms if preserved is not None else 60_000
    for policy in list(policies):
        targets = grouped[policy.id]
        ids = [target.deployment_id for target in targets]
        if deployment.id not in ids:
            continue
        if ids == [deployment.id]:
            _delete_policy(db, policy)
            continue
        if name is None:
            continue
        db.execute(
            delete(RoutePolicyTarget).where(
                RoutePolicyTarget.policy_id == policy.id,
                RoutePolicyTarget.deployment_id == deployment.id,
            )
        )
        db.flush()
        left = _targets_of(db, policy.id)
        if not left:
            db.delete(policy)
            db.flush()
            continue
        for position, target in enumerate(left):
            target.position = position
        db.flush()

    deployment.alias = name
    try:
        db.flush()
    except IntegrityError as err:
        raise AliasError("alias_taken") from err
    if name is None and not exclusive:
        return
    call_name = name if name is not None else deployment.provider_model
    for owner in touched:
        policy = RoutePolicy(
            id=uuid7(),
            project_id=owner,
            public_model=call_name,
            capability=deployment.capability,
            strategy=strategy,
            max_attempts=max_attempts,
            per_try_timeout_ms=per_try_timeout_ms,
            total_timeout_ms=total_timeout_ms,
        )
        db.add(policy)
        db.flush()
        db.add(
            RoutePolicyTarget(
                policy_id=policy.id,
                position=0,
                deployment_id=deployment.id,
                weight=1,
            )
        )
        db.flush()
