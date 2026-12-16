"""RBAC matrix. `team` is limited to the actor's teams. `dev` is development only."""

import uuid
from dataclasses import dataclass

YES = "yes"
TEAM = "team"
DEV = "dev"

# Columns: owner, org admin, billing, team_admin, developer, viewer, admin key.
MATRIX: dict[str, tuple[str, str, str, str, str, str, str]] = {
    "org.read": ("yes", "yes", "yes", "yes", "yes", "yes", "yes"),
    "org.update": ("yes", "yes", "no", "no", "no", "no", "yes"),
    "org.delete": ("yes", "no", "no", "no", "no", "no", "no"),
    "team.create": ("yes", "yes", "no", "no", "no", "no", "yes"),
    "team.read": ("yes", "yes", "no", "team", "team", "team", "yes"),
    "team.update": ("yes", "yes", "no", "team", "no", "no", "yes"),
    "team.delete": ("yes", "yes", "no", "no", "no", "no", "yes"),
    "team.member.manage": ("yes", "yes", "no", "team", "no", "no", "yes"),
    "project.create": ("yes", "yes", "no", "team", "no", "no", "yes"),
    "project.read": ("yes", "yes", "no", "team", "team", "team", "yes"),
    "project.update": ("yes", "yes", "no", "team", "no", "no", "yes"),
    "project.delete": ("yes", "yes", "no", "team", "no", "no", "yes"),
    "key.create": ("yes", "yes", "no", "team", "dev", "no", "yes"),
    "key.create_production": ("yes", "yes", "no", "team", "no", "no", "yes"),
    "key.read": ("yes", "yes", "no", "team", "team", "team", "yes"),
    "key.revoke": ("yes", "yes", "no", "team", "dev", "no", "yes"),
    "credential.create": ("yes", "yes", "no", "no", "no", "no", "yes"),
    "credential.read": ("yes", "yes", "no", "team", "no", "no", "yes"),
    "credential.delete": ("yes", "yes", "no", "no", "no", "no", "yes"),
    "deployment.read": ("yes", "yes", "no", "team", "team", "no", "yes"),
    "deployment.write": ("yes", "yes", "no", "no", "no", "no", "yes"),
    "policy.read": ("yes", "yes", "no", "team", "team", "team", "yes"),
    "policy.write": ("yes", "yes", "no", "team", "dev", "no", "yes"),
    "policy.write_production": ("yes", "yes", "no", "team", "no", "no", "yes"),
    "budget.read": ("yes", "yes", "yes", "team", "no", "team", "yes"),
    "budget.write": ("yes", "yes", "yes", "team", "no", "no", "yes"),
    "rate_limit.read": ("yes", "yes", "yes", "team", "team", "team", "yes"),
    "rate_limit.write": ("yes", "yes", "no", "team", "no", "no", "yes"),
    "price.read": ("yes", "yes", "yes", "team", "no", "no", "yes"),
    "price.write": ("yes", "yes", "no", "no", "no", "no", "yes"),
    "usage.read": ("yes", "yes", "no", "team", "team", "team", "yes"),
    "usage.read_cost_only": ("yes", "yes", "yes", "team", "team", "team", "yes"),
    "request.read": ("yes", "yes", "no", "team", "team", "team", "yes"),
    "audit.read": ("yes", "yes", "no", "team", "no", "team", "yes"),
    "membership.manage": ("yes", "yes", "no", "no", "no", "no", "yes"),
    "invitation.create": ("yes", "yes", "no", "team", "no", "no", "yes"),
    "admin_key.create": ("yes", "yes", "no", "no", "no", "no", "yes"),
    "admin_key.revoke": ("yes", "yes", "no", "no", "no", "no", "yes"),
}

_ORG_COLUMN = {"owner": 0, "admin": 1, "billing": 2}
_TEAM_COLUMN = {"team_admin": 3, "developer": 4, "viewer": 5}
_ADMIN_KEY_COLUMN = 6


@dataclass
class Actor:
    kind: str
    user_id: uuid.UUID | None
    admin_key_id: bytes | None
    admin_key_owner_id: uuid.UUID | None
    org_roles: dict[uuid.UUID, str]
    team_roles: dict[uuid.UUID, str]
    team_org: dict[uuid.UUID, uuid.UUID]
    must_change_password: bool
    csrf: str | None
    session_id: uuid.UUID | None

    def __repr__(self) -> str:
        return f"Actor(kind={self.kind}, user_id={self.user_id})"


def _match(cell: str, *, team_ok: bool, environment: str | None) -> bool:
    if cell == YES:
        return True
    if cell == TEAM:
        return team_ok
    if cell == DEV:
        return team_ok and environment == "development"
    return False


def allows(
    actor: Actor,
    permission: str,
    org_id: uuid.UUID,
    team_id: uuid.UUID | None,
    environment: str | None,
) -> bool:
    row = MATRIX.get(permission)
    if row is None:
        return False
    if actor.kind == "admin_key":
        if org_id not in actor.org_roles:
            return False
        return _match(row[_ADMIN_KEY_COLUMN], team_ok=True, environment=environment)
    role = actor.org_roles.get(org_id)
    if role is None:
        return False
    if role in _ORG_COLUMN and _match(
        row[_ORG_COLUMN[role]],
        team_ok=role in {"owner", "admin"},
        environment=environment,
    ):
        return True
    if permission == "org.read":
        return True
    if team_id is None:
        return False
    team_role = actor.team_roles.get(team_id)
    if team_role is None or actor.team_org.get(team_id) != org_id:
        return False
    column = _TEAM_COLUMN.get(team_role)
    if column is None:
        return False
    return _match(row[column], team_ok=True, environment=environment)


def allows_any_team(
    actor: Actor,
    permission: str,
    org_id: uuid.UUID,
    environment: str | None = None,
) -> bool:
    if allows(actor, permission, org_id, None, environment):
        return True
    for team_id, org in actor.team_org.items():
        if org == org_id and allows(actor, permission, org_id, team_id, environment):
            return True
    return False
