"""Endpoint and credential rules for named providers.

Google AI Studio, Vertex AI, Amazon Bedrock, Bedrock Mantle, the Meta Model
API, and OpenRouter are called through their OpenAI-compatible chat surfaces.
The gateway still sends ``Authorization: Bearer``. What changes is the host,
the path, and which secret is allowed.

Vertex also accepts a service-account JSON key. That key is not the bearer
token. The caller exchanges it for a short-lived Google access token.
Bedrock's OpenAI surfaces accept a Bedrock API key as that bearer token.
IAM access key ids are a different credential and are rejected.
"""

from __future__ import annotations

import json
import re

from ih_control.providers.errors import ProviderInputError
from ih_control.providers.google_token import ServiceAccountError, validate_service_account
from ih_control.providers.search import (
    canonical_search_base,
    clean_search_options,
    validate_search_secret,
)

OPENAI_FAMILY = frozenset(
    {
        "openai",
        "openai_compatible",
        "google_ai_studio",
        "vertex_ai",
        "bedrock",
        "bedrock_mantle",
        "meta",
        "openrouter",
    }
)
ANTHROPIC_FAMILY = frozenset({"anthropic", "anthropic_compatible"})

AI_STUDIO_BASE = "https://generativelanguage.googleapis.com/v1beta/openai"
META_BASE = "https://api.meta.ai/v1"
OPENROUTER_BASE = "https://openrouter.ai/api/v1"
_META_KEY = re.compile(r"^LLM_[0-9]{6,}_[A-Za-z0-9_-]{8,}$")
_OPENROUTER_KEY = re.compile(r"^sk-or-v1-[A-Za-z0-9_-]{20,}$")
_GCP_PROJECT = re.compile(r"^[a-z][a-z0-9-]{4,28}[a-z0-9]$")
_GCP_LOCATION = re.compile(r"^[a-z]+(?:-[a-z0-9]+)*$")
_AWS_REGION = re.compile(r"^[a-z]{2}(?:-[a-z]+)+-\d+$")


def protocol_family(provider: str) -> str:
    if provider in OPENAI_FAMILY:
        return "openai"
    if provider in ANTHROPIC_FAMILY:
        return "anthropic"
    if provider == "search":
        return "search"
    raise ProviderInputError("provider")


def canonical_base_url(
    *,
    provider: str,
    base_url: str,
    gcp_project: str | None = None,
    gcp_location: str | None = None,
    aws_region: str | None = None,
    mantle_route: str | None = None,
) -> str:
    """Return the base URL to store. Named cloud providers ignore ``base_url``."""
    if provider == "google_ai_studio":
        return AI_STUDIO_BASE
    if provider == "meta":
        return META_BASE
    if provider == "openrouter":
        return OPENROUTER_BASE
    if provider == "vertex_ai":
        return _vertex_base(gcp_project, gcp_location)
    if provider == "bedrock":
        return f"https://bedrock-runtime.{_region(aws_region)}.amazonaws.com/openai/v1"
    if provider == "bedrock_mantle":
        route = mantle_route or "v1"
        if route not in {"v1", "openai"}:
            raise ProviderInputError("mantle_route")
        prefix = "openai/v1" if route == "openai" else "v1"
        return f"https://bedrock-mantle.{_region(aws_region)}.api.aws/{prefix}"
    if provider == "search":
        raise ProviderInputError("search_engine")
    if provider in OPENAI_FAMILY or provider in ANTHROPIC_FAMILY:
        return base_url
    raise ProviderInputError("provider")


def canonical_search_url(engine: str, base_url: str) -> str:
    """Operator ``base_url`` wins over the vendor default."""
    return canonical_search_base(engine, base_url)


def validate_secret(provider: str, secret: str) -> None:
    if provider == "google_ai_studio":
        _reject_json_key(secret, "studio_key")
        if len(secret.strip()) < 10:
            raise ProviderInputError("studio_key")
        return
    if provider == "meta":
        _validate_meta_key(secret)
        return
    if provider == "openrouter":
        _validate_openrouter_key(secret)
        return
    if provider == "vertex_ai":
        _validate_vertex_secret(secret)
        return
    if provider in {"bedrock", "bedrock_mantle"}:
        _validate_bedrock_key(secret)
        return
    if provider == "search":
        raise ProviderInputError("search_engine")


def _vertex_base(project: str | None, location: str | None) -> str:
    project_id = (project or "").strip().lower()
    if _GCP_PROJECT.fullmatch(project_id) is None:
        raise ProviderInputError("gcp_project")
    loc = (location or "").strip().lower()
    if loc == "" or _GCP_LOCATION.fullmatch(loc) is None or len(loc) > 40:
        raise ProviderInputError("gcp_location")
    host = (
        "aiplatform.googleapis.com" if loc == "global" else f"{loc}-aiplatform.googleapis.com"
    )
    return f"https://{host}/v1beta1/projects/{project_id}/locations/{loc}/endpoints/openapi"


def _region(value: str | None) -> str:
    region = (value or "").strip().lower()
    if _AWS_REGION.fullmatch(region) is None or len(region) > 32:
        raise ProviderInputError("aws_region")
    return region


def _reject_json_key(secret: str, code: str) -> None:
    stripped = secret.lstrip()
    if (
        stripped.startswith("{")
        or "BEGIN PRIVATE KEY" in secret
        or "BEGIN RSA PRIVATE KEY" in secret
    ):
        raise ProviderInputError(code)


def _validate_vertex_secret(secret: str) -> None:
    stripped = secret.lstrip()
    if not stripped.startswith("{"):
        _reject_json_key(secret, "vertex_key")
        if len(secret.strip()) < 20:
            raise ProviderInputError("vertex_key")
        return
    try:
        parsed = json.loads(secret)
    except json.JSONDecodeError as err:
        raise ProviderInputError("vertex_account") from err
    try:
        validate_service_account(parsed)
    except ServiceAccountError as err:
        raise ProviderInputError("vertex_account") from err


def validate_search_credential(
    engine: str, secret: str, options: dict[str, str] | None
) -> dict[str, str]:
    validate_search_secret(engine, secret)
    return clean_search_options(engine, options)


def _validate_meta_key(secret: str) -> None:
    _reject_json_key(secret, "meta_key")
    if _META_KEY.fullmatch(secret.strip()) is None:
        raise ProviderInputError("meta_key")


def _validate_openrouter_key(secret: str) -> None:
    _reject_json_key(secret, "openrouter_key")
    if _OPENROUTER_KEY.fullmatch(secret.strip()) is None:
        raise ProviderInputError("openrouter_key")


def _validate_bedrock_key(secret: str) -> None:
    stripped = secret.strip()
    if stripped.startswith("{") or "aws_secret_access_key" in stripped.lower():
        raise ProviderInputError("bedrock_key")
    if stripped.startswith(("AKIA", "ASIA")):
        raise ProviderInputError("bedrock_key")
    if len(stripped) < 16:
        raise ProviderInputError("bedrock_key")
