"""Request bodies for `/api/v1`."""

import uuid
from datetime import UTC, datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

Capability = Literal[
    "text.chat",
    "text.completions",
    "text.embeddings",
    "text.count_tokens",
    "image.generate",
    "image.edit",
    "video.generate",
    "vision.ocr",
    "audio.transcribe",
    "audio.speech",
    "search.query",
]
ProviderName = Literal[
    "openai",
    "anthropic",
    "openai_compatible",
    "anthropic_compatible",
    "google_ai_studio",
    "vertex_ai",
    "bedrock",
    "bedrock_mantle",
    "meta",
    "openrouter",
    "search",
]
Environment = Literal["production", "development"]
TeamRole = Literal["team_admin", "developer", "viewer"]
InviteOrgRole = Literal["member", "admin", "billing"]
OrgRole = Literal["owner", "admin", "billing", "member"]
Strategy = Literal["priority", "weighted"]
ScopeType = Literal["org", "team", "project", "key"]
Period = Literal["day", "month"]


class APIModel(BaseModel):
    model_config = ConfigDict(hide_input_in_errors=True)


class LoginBody(APIModel):
    email: str = Field(min_length=3, max_length=320)
    password: str = Field(min_length=1, max_length=1024)


class PasswordBody(APIModel):
    current_password: str = Field(min_length=1, max_length=1024)
    new_password: str = Field(min_length=12, max_length=1024)


class NameBody(APIModel):
    name: str = Field(min_length=1, max_length=200)


class OrgPatch(APIModel):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    request_body_retention: Literal["off", "redacted"] | None = None
    sso_required: bool | None = None

    @model_validator(mode="after")
    def at_least_one_field(self):
        if self.name is None and self.request_body_retention is None and self.sso_required is None:
            raise ValueError("name, request_body_retention, or sso_required is required")
        return self


class IdpPut(APIModel):
    issuer: str = Field(min_length=1, max_length=2048)
    client_id: str = Field(min_length=1, max_length=200)
    client_secret: str = Field(min_length=1, max_length=4096)
    scopes: str = Field(default="openid email profile", min_length=1, max_length=500)


class TeamCreate(APIModel):
    name: str = Field(min_length=1, max_length=200)
    slug: str = Field(min_length=1, max_length=64)


class MemberWrite(APIModel):
    user_id: uuid.UUID
    role: TeamRole


class MemberPatch(APIModel):
    role: TeamRole


class InvitationCreate(APIModel):
    email: str = Field(min_length=3, max_length=320)
    org_role: InviteOrgRole
    team_id: uuid.UUID | None = None
    team_role: TeamRole | None = None

    @model_validator(mode="after")
    def team_pair(self):
        if (self.team_id is None) != (self.team_role is None):
            raise ValueError("team_id and team_role are set together")
        return self


class InvitationAccept(APIModel):
    token: str = Field(min_length=1, max_length=512)
    name: str = Field(min_length=1, max_length=200)
    password: str = Field(min_length=12, max_length=1024)


class InvitationCreated(APIModel):
    id: uuid.UUID | None = None
    email: str
    expires_at: datetime | None = None
    token: str | None = None
    user_id: uuid.UUID | None = None
    role: TeamRole | None = None


class InvitationAccepted(APIModel):
    user_id: uuid.UUID


class ProjectCreate(APIModel):
    name: str = Field(min_length=1, max_length=200)
    slug: str = Field(min_length=1, max_length=64)
    environment: Environment


class ProjectPatch(APIModel):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    slug: str | None = Field(default=None, min_length=1, max_length=64)
    ip_allowlist: list[str] | None = None
    environment: Environment | None = None


def _future_expiry(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=UTC)
    if value <= datetime.now(UTC):
        raise ValueError("expires_at")
    return value


class KeyCreate(APIModel):
    name: str = Field(min_length=1, max_length=200)
    expires_at: datetime | None = None
    model_allowlist: list[str] | None = None

    @field_validator("expires_at")
    @classmethod
    def expiry_in_the_future(cls, value: datetime | None) -> datetime | None:
        return _future_expiry(value)


class ScopedKeyCreate(KeyCreate):
    """Issue one key for every project, for selected projects, or for selected teams."""

    scope: Literal["all", "projects", "teams"]
    project_ids: list[uuid.UUID] = Field(default_factory=list)
    team_ids: list[uuid.UUID] = Field(default_factory=list)
    environment: Literal["development", "production"] | None = None


class KeyPatch(APIModel):
    """Replace the models a key may call. Null or an empty list means every published model."""

    model_allowlist: list[str] | None = None

    @field_validator("model_allowlist")
    @classmethod
    def clean_models(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        cleaned: list[str] = []
        seen: set[str] = set()
        for item in value:
            name = item.strip()
            if not name or len(name) > 200:
                raise ValueError("Each model name must be 1–200 characters.")
            if name in seen:
                continue
            seen.add(name)
            cleaned.append(name)
        if len(cleaned) > 64:
            raise ValueError("Choose at most 64 models.")
        return cleaned or None


class CredentialCreate(APIModel):
    name: str = Field(min_length=1, max_length=200)
    provider: ProviderName
    base_url: str = Field(default="", max_length=2048)
    secret: str = Field(default="", max_length=16384)
    anthropic_version_default: str | None = Field(default=None, max_length=64)
    gcp_project: str | None = Field(default=None, max_length=64)
    gcp_location: str | None = Field(default=None, max_length=40)
    aws_region: str | None = Field(default=None, max_length=32)
    mantle_route: Literal["v1", "openai"] | None = None
    search_engine: str | None = Field(default=None, max_length=64)
    search_options: dict[str, str] | None = None

    @model_validator(mode="after")
    def secret_present_for_model_providers(self):
        if self.provider != "search" and len(self.secret) < 1:
            raise ValueError("secret")
        return self


class TokenPrice(APIModel):
    input_micro_usd_per_mtok: int | None = Field(default=None, ge=0)
    output_micro_usd_per_mtok: int | None = Field(default=None, ge=0)
    cache_read_micro_usd_per_mtok: int | None = Field(default=None, ge=0)
    cache_write_micro_usd_per_mtok: int | None = Field(default=None, ge=0)


class DeploymentCreate(APIModel):
    credential_id: uuid.UUID
    provider_model: str = Field(min_length=1, max_length=200)
    capability: Capability
    alias: str | None = Field(default=None, max_length=200)
    project_ids: list[uuid.UUID] = Field(default_factory=list)
    price: TokenPrice | None = None


class DeploymentPatch(APIModel):
    enabled: bool | None = None
    provider_model: str | None = Field(default=None, min_length=1, max_length=200)
    capability: Capability | None = None
    alias: str | None = Field(default=None, max_length=200)
    project_ids: list[uuid.UUID] | None = None
    price: TokenPrice | None = None


class ModelCheck(APIModel):
    provider_model: str = Field(min_length=1, max_length=200)
    capability: Capability
    generate: bool = False


class RouteTargetBody(APIModel):
    position: int = Field(ge=0, le=7)
    deployment_id: uuid.UUID
    weight: int = Field(ge=0, le=1000)


class RoutePut(APIModel):
    capability: Capability
    strategy: Strategy
    max_attempts: int = Field(ge=1, le=3)
    per_try_timeout_ms: int = Field(ge=1, le=600_000)
    total_timeout_ms: int = Field(ge=1, le=600_000)
    targets: list[RouteTargetBody] = Field(min_length=1, max_length=8)


class BudgetPut(APIModel):
    scope_type: ScopeType
    scope_id: str = Field(min_length=1, max_length=128)
    period: Period
    amount_micro_usd: int = Field(ge=0)


class RateLimitPut(APIModel):
    scope_type: ScopeType
    scope_id: str = Field(min_length=1, max_length=128)
    rpm: int | None = Field(default=None, gt=0)
    tpm: int | None = Field(default=None, gt=0)
    max_concurrent: int | None = Field(default=None, gt=0)

    @model_validator(mode="after")
    def one_limit(self):
        if self.rpm is None and self.tpm is None and self.max_concurrent is None:
            raise ValueError("at least one of rpm, tpm, or max_concurrent is required")
        return self


class PricePut(APIModel):
    provider: ProviderName
    provider_model: str = Field(min_length=1, max_length=200)
    capability: Capability
    input_micro_usd_per_mtok: int | None = Field(default=None, ge=0)
    output_micro_usd_per_mtok: int | None = Field(default=None, ge=0)
    cache_read_micro_usd_per_mtok: int | None = Field(default=None, ge=0)
    cache_write_micro_usd_per_mtok: int | None = Field(default=None, ge=0)


class AdminKeyCreate(APIModel):
    name: str = Field(min_length=1, max_length=200)
    expires_at: datetime | None = None

    @field_validator("expires_at")
    @classmethod
    def expiry_in_the_future(cls, value: datetime | None) -> datetime | None:
        return _future_expiry(value)


class MembershipWrite(APIModel):
    user_id: uuid.UUID
    role: OrgRole
