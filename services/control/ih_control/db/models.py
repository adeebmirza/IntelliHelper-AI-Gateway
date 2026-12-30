"""Postgres tables through `price_table`, plus `audit_events`.

`usage_*` tables are created in Alembic `0002`, `request_metadata` in
Alembic `0003`, and `identity_providers` in Alembic `0004`; none has an ORM
class the data plane needs.
There is no `virtual_keys.environment`; the prefix comes from
`projects.environment`.
"""

import uuid
from datetime import date, datetime

from sqlalchemy import (
    BigInteger,
    Boolean,
    Date,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    LargeBinary,
    Text,
    UniqueConstraint,
)
from sqlalchemy.dialects.postgresql import ARRAY, CIDR, INET, JSONB
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class Base(DeclarativeBase):
    pass


class Organization(Base):
    __tablename__ = "organizations"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(Text)
    slug: Mapped[str] = mapped_column(Text, unique=True)
    request_body_retention: Mapped[str] = mapped_column(Text, default="off")
    sso_required: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime]
    updated_at: Mapped[datetime]

    def __repr__(self) -> str:
        return f"Organization(id={self.id})"


class User(Base):
    __tablename__ = "users"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    email: Mapped[str] = mapped_column(Text, unique=True)
    name: Mapped[str] = mapped_column(Text)
    password_hash: Mapped[str | None] = mapped_column(Text)
    must_change_password: Mapped[bool] = mapped_column(Boolean, default=False)
    disabled_at: Mapped[datetime | None]
    created_at: Mapped[datetime]

    def __repr__(self) -> str:
        return f"User(id={self.id})"


class Session(Base):
    __tablename__ = "sessions"
    __table_args__ = (Index("sessions_user_id_idx", "user_id"),)

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    token_hash: Mapped[bytes] = mapped_column(LargeBinary, unique=True)
    csrf_token: Mapped[str] = mapped_column(Text)
    last_seen_at: Mapped[datetime]
    absolute_expires_at: Mapped[datetime]
    created_at: Mapped[datetime]
    ip: Mapped[str | None] = mapped_column(INET)
    user_agent: Mapped[str | None] = mapped_column(Text)

    def __repr__(self) -> str:
        return f"Session(id={self.id})"


class OrgMembership(Base):
    __tablename__ = "org_memberships"

    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"), primary_key=True)
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"), primary_key=True)
    role: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime]


class Team(Base):
    __tablename__ = "teams"
    __table_args__ = (
        UniqueConstraint("org_id", "slug"),
        Index("teams_org_id_idx", "org_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"))
    name: Mapped[str] = mapped_column(Text)
    slug: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime]


class TeamMembership(Base):
    __tablename__ = "team_memberships"

    team_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("teams.id"), primary_key=True)
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"), primary_key=True)
    role: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime]


class Project(Base):
    __tablename__ = "projects"
    __table_args__ = (
        UniqueConstraint("team_id", "slug"),
        UniqueConstraint("id", "org_id", "team_id"),
        Index("projects_org_id_idx", "org_id"),
        Index("projects_team_id_idx", "team_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"))
    team_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("teams.id"))
    name: Mapped[str] = mapped_column(Text)
    slug: Mapped[str] = mapped_column(Text)
    environment: Mapped[str] = mapped_column(Text)
    ip_allowlist: Mapped[list] = mapped_column(ARRAY(CIDR), default=list)
    created_at: Mapped[datetime]


class SnapshotState(Base):
    __tablename__ = "snapshot_state"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    desired_revision: Mapped[int] = mapped_column(BigInteger)
    published_revision: Mapped[int] = mapped_column(BigInteger)


class Invitation(Base):
    __tablename__ = "invitations"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"))
    email: Mapped[str] = mapped_column(Text)
    org_role: Mapped[str] = mapped_column(Text)
    team_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("teams.id"))
    team_role: Mapped[str | None] = mapped_column(Text)
    token_hash: Mapped[bytes] = mapped_column(LargeBinary)
    expires_at: Mapped[datetime]
    accepted_at: Mapped[datetime | None]
    created_by: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime]


class VirtualKey(Base):
    __tablename__ = "virtual_keys"
    __table_args__ = (
        ForeignKeyConstraint(
            ["project_id", "org_id", "team_id"],
            ["projects.id", "projects.org_id", "projects.team_id"],
        ),
        Index("virtual_keys_project_idx", "project_id"),
    )

    id: Mapped[bytes] = mapped_column(LargeBinary, primary_key=True)
    org_id: Mapped[uuid.UUID]
    team_id: Mapped[uuid.UUID]
    project_id: Mapped[uuid.UUID]
    name: Mapped[str] = mapped_column(Text)
    key_prefix: Mapped[str] = mapped_column(Text)
    secret_hash: Mapped[bytes] = mapped_column(LargeBinary)
    model_allowlist: Mapped[list | None] = mapped_column(ARRAY(Text))
    expires_at: Mapped[datetime | None]
    revoked_at: Mapped[datetime | None]
    created_by: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime]

    def __repr__(self) -> str:
        return f"VirtualKey(id_len={len(self.id) if self.id else 0})"


class VirtualKeyProject(Base):
    """Projects a virtual key may call. `position` is the order the key was granted."""

    __tablename__ = "virtual_key_projects"
    __table_args__ = (Index("virtual_key_projects_project_idx", "project_id"),)

    key_id: Mapped[bytes] = mapped_column(
        LargeBinary, ForeignKey("virtual_keys.id", ondelete="CASCADE"), primary_key=True
    )
    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id"), primary_key=True)
    position: Mapped[int] = mapped_column(Integer)


class AdminKey(Base):
    __tablename__ = "admin_keys"

    id: Mapped[bytes] = mapped_column(LargeBinary, primary_key=True)
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"))
    name: Mapped[str] = mapped_column(Text)
    secret_hash: Mapped[bytes] = mapped_column(LargeBinary)
    expires_at: Mapped[datetime | None]
    revoked_at: Mapped[datetime | None]
    created_by: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime]

    def __repr__(self) -> str:
        return "AdminKey([redacted])"


class IdentityProvider(Base):
    __tablename__ = "identity_providers"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"), unique=True)
    issuer: Mapped[str] = mapped_column(Text)
    client_id: Mapped[str] = mapped_column(Text)
    scopes: Mapped[str] = mapped_column(Text, default="openid email profile")
    ciphertext: Mapped[bytes] = mapped_column(LargeBinary)
    nonce: Mapped[bytes] = mapped_column(LargeBinary)
    dek_wrapped: Mapped[bytes] = mapped_column(LargeBinary)
    dek_nonce: Mapped[bytes] = mapped_column(LargeBinary)
    created_at: Mapped[datetime]
    updated_at: Mapped[datetime]

    def __repr__(self) -> str:
        return f"IdentityProvider(id={self.id})"


class ProviderCredential(Base):
    __tablename__ = "provider_credentials"
    __table_args__ = (UniqueConstraint("org_id", "name"),)

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"))
    name: Mapped[str] = mapped_column(Text)
    provider: Mapped[str] = mapped_column(Text)
    base_url: Mapped[str] = mapped_column(Text)
    anthropic_version_default: Mapped[str | None] = mapped_column(Text)
    search_engine: Mapped[str | None] = mapped_column(Text)
    search_options: Mapped[str | None] = mapped_column(Text)
    ciphertext: Mapped[bytes] = mapped_column(LargeBinary)
    nonce: Mapped[bytes] = mapped_column(LargeBinary)
    dek_wrapped: Mapped[bytes] = mapped_column(LargeBinary)
    dek_nonce: Mapped[bytes] = mapped_column(LargeBinary)
    created_at: Mapped[datetime]

    def __repr__(self) -> str:
        return f"ProviderCredential(id={self.id}, provider={self.provider})"


class Deployment(Base):
    __tablename__ = "deployments"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"))
    credential_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("provider_credentials.id"))
    provider_model: Mapped[str] = mapped_column(Text)
    capability: Mapped[str] = mapped_column(Text)
    alias: Mapped[str | None] = mapped_column(Text)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime]


class RoutePolicy(Base):
    __tablename__ = "route_policies"
    __table_args__ = (UniqueConstraint("project_id", "public_model"),)

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id"))
    public_model: Mapped[str] = mapped_column(Text)
    capability: Mapped[str] = mapped_column(Text)
    strategy: Mapped[str] = mapped_column(Text)
    max_attempts: Mapped[int] = mapped_column(Integer, default=3)
    per_try_timeout_ms: Mapped[int] = mapped_column(Integer, default=30000)
    total_timeout_ms: Mapped[int] = mapped_column(Integer, default=600000)


class RoutePolicyTarget(Base):
    __tablename__ = "route_policy_targets"

    policy_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("route_policies.id", ondelete="CASCADE"), primary_key=True
    )
    position: Mapped[int] = mapped_column(Integer, primary_key=True)
    deployment_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("deployments.id"))
    weight: Mapped[int] = mapped_column(Integer, default=1)


class BudgetPolicy(Base):
    __tablename__ = "budget_policies"
    __table_args__ = (UniqueConstraint("scope_type", "scope_id", "period"),)

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    scope_type: Mapped[str] = mapped_column(Text)
    scope_id: Mapped[str] = mapped_column(Text)
    period: Mapped[str] = mapped_column(Text)
    amount_micro_usd: Mapped[int] = mapped_column(BigInteger)


class RateLimitPolicy(Base):
    __tablename__ = "rate_limit_policies"
    __table_args__ = (UniqueConstraint("scope_type", "scope_id"),)

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    scope_type: Mapped[str] = mapped_column(Text)
    scope_id: Mapped[str] = mapped_column(Text)
    rpm: Mapped[int | None] = mapped_column(Integer)
    tpm: Mapped[int | None] = mapped_column(Integer)
    max_concurrent: Mapped[int | None] = mapped_column(Integer)


class Price(Base):
    __tablename__ = "price_table"
    __table_args__ = (
        UniqueConstraint("provider", "provider_model", "capability", "effective_from"),
    )

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    provider: Mapped[str] = mapped_column(Text)
    provider_model: Mapped[str] = mapped_column(Text)
    capability: Mapped[str] = mapped_column(Text)
    currency: Mapped[str] = mapped_column(Text, default="USD")
    input_micro_usd_per_mtok: Mapped[int | None] = mapped_column(BigInteger)
    output_micro_usd_per_mtok: Mapped[int | None] = mapped_column(BigInteger)
    cache_read_micro_usd_per_mtok: Mapped[int | None] = mapped_column(BigInteger)
    cache_write_micro_usd_per_mtok: Mapped[int | None] = mapped_column(BigInteger)
    effective_from: Mapped[date] = mapped_column(Date)
    source: Mapped[str] = mapped_column(Text)


class AuditEvent(Base):
    __tablename__ = "audit_events"
    __table_args__ = (Index("audit_events_org_created_idx", "org_id", "created_at"),)

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    org_id: Mapped[uuid.UUID]
    actor_user_id: Mapped[uuid.UUID | None]
    action: Mapped[str] = mapped_column(Text)
    target_type: Mapped[str] = mapped_column(Text)
    target_id: Mapped[str | None] = mapped_column(Text)
    meta: Mapped[dict] = mapped_column("metadata", JSONB, default=dict)
    ip: Mapped[str | None] = mapped_column(INET)
    created_at: Mapped[datetime]

    def __repr__(self) -> str:
        return f"AuditEvent(id={self.id}, action={self.action})"
