"""Endpoint and credential rules for the cloud providers."""

import json

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

from ih_control.providers.catalog import (
    ProviderInputError,
    canonical_base_url,
    protocol_family,
    validate_secret,
)
from ih_control.providers.google_token import _assertion, validate_service_account


def _pem() -> str:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    return key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode("ascii")


def _account() -> str:
    return json.dumps(
        {
            "type": "service_account",
            "client_email": "sa@example.iam.gserviceaccount.com",
            "private_key": _pem(),
            "token_uri": "https://oauth2.googleapis.com/token",
        }
    )


def test_cloud_providers_use_the_openai_family_and_fixed_endpoints() -> None:
    for provider in (
        "google_ai_studio",
        "vertex_ai",
        "bedrock",
        "bedrock_mantle",
        "meta",
        "openrouter",
    ):
        assert protocol_family(provider) == "openai"
    assert (
        canonical_base_url(provider="google_ai_studio", base_url="https://evil.example/v1")
        == "https://generativelanguage.googleapis.com/v1beta/openai"
    )
    assert canonical_base_url(
        provider="vertex_ai",
        base_url="",
        gcp_project="my-vertex-project",
        gcp_location="global",
    ) == (
        "https://aiplatform.googleapis.com/v1beta1/projects/my-vertex-project"
        "/locations/global/endpoints/openapi"
    )
    assert canonical_base_url(
        provider="vertex_ai",
        base_url="",
        gcp_project="my-vertex-project",
        gcp_location="us-central1",
    ).startswith(
        "https://us-central1-aiplatform.googleapis.com/v1beta1/projects/my-vertex-project/"
    )
    assert canonical_base_url(provider="bedrock", base_url="", aws_region="us-east-1") == (
        "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1"
    )
    assert (
        canonical_base_url(
            provider="bedrock_mantle", base_url="", aws_region="eu-west-1", mantle_route="openai"
        )
        == "https://bedrock-mantle.eu-west-1.api.aws/openai/v1"
    )
    assert (
        canonical_base_url(provider="meta", base_url="https://evil.example/v1")
        == "https://api.meta.ai/v1"
    )
    assert (
        canonical_base_url(provider="openrouter", base_url="https://evil.example/v1")
        == "https://openrouter.ai/api/v1"
    )


def test_cloud_credentials_reject_the_wrong_secret_shape() -> None:
    validate_secret("google_ai_studio", "AIza" + "x" * 20)
    validate_secret("vertex_ai", "ya29." + "t" * 40)
    validate_secret("vertex_ai", _account())
    validate_secret("bedrock", "bedrock-api-key-value")
    validate_secret("meta", "LLM_1607358788850350_nx9secretLJY")
    validate_secret("openrouter", "sk-or-v1-" + "a" * 32)
    for provider, secret, code in (
        ("google_ai_studio", _account(), "studio_key"),
        ("meta", "sk-not-a-meta-key", "meta_key"),
        ("openrouter", "sk-not-openrouter", "openrouter_key"),
        ("vertex_ai", "short", "vertex_key"),
        ("bedrock", "AKIAIOSFODNN7EXAMPLE", "bedrock_key"),
        ("bedrock_mantle", '{"aws_secret_access_key":"x"}', "bedrock_key"),
    ):
        try:
            validate_secret(provider, secret)
        except ProviderInputError as err:
            assert err.code == code
        else:
            raise AssertionError(provider)
    try:
        canonical_base_url(
            provider="vertex_ai",
            base_url="",
            gcp_project="bad",
            gcp_location="global",
        )
    except ProviderInputError as err:
        assert err.code == "gcp_project"
    else:
        raise AssertionError("project")


def test_service_account_assertion_is_a_jwt_for_the_fixed_token_host() -> None:
    account = validate_service_account(json.loads(_account()))
    token = _assertion(account["client_email"], account["private_key"])
    header, payload, signature = token.split(".")
    assert header and payload and signature
    assert json.loads(_pad(header))["alg"] == "RS256"
    claims = json.loads(_pad(payload))
    assert claims["aud"] == "https://oauth2.googleapis.com/token"
    assert claims["scope"] == "https://www.googleapis.com/auth/cloud-platform"
    assert claims["iss"] == "sa@example.iam.gserviceaccount.com"


def _pad(segment: str) -> str:
    import base64

    padded = segment + "=" * (-len(segment) % 4)
    return base64.urlsafe_b64decode(padded)


def _login(client, email: str, password: str) -> str:
    response = client.post("/api/v1/login", json={"email": email, "password": password})
    assert response.status_code == 200, response.text
    token = client.cookies.get("ih_csrf")
    assert token
    return token


def _call(client, csrf: str, method: str, path: str, **kwargs):
    headers = dict(kwargs.pop("headers", {}))
    if method != "GET":
        headers["X-CSRF-Token"] = csrf
    return client.request(method, path, headers=headers, **kwargs)


def test_create_cloud_credentials_stores_the_canonical_url(stack) -> None:
    client, _runtime, password = stack
    csrf = _login(client, "owner@example.com", password)
    _call(
        client,
        csrf,
        "POST",
        "/api/v1/me/password",
        json={"current_password": password, "new_password": "replacement-password"},
    )
    org_id = client.get("/api/v1/me").json()["org_memberships"][0]["org_id"]
    created = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/orgs/{org_id}/credentials",
        json={
            "name": "Mantle",
            "provider": "bedrock_mantle",
            "base_url": "https://evil.example/v1",
            "secret": "bedrock-api-key-value",
            "aws_region": "us-east-1",
            "mantle_route": "v1",
        },
    )
    assert created.status_code == 201, created.text
    assert created.json()["base_url"] == "https://bedrock-mantle.us-east-1.api.aws/v1"
    assert "bedrock-api-key-value" not in created.text
    rejected = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/orgs/{org_id}/credentials",
        json={
            "name": "Runtime",
            "provider": "bedrock",
            "base_url": "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1",
            "secret": "AKIAIOSFODNN7EXAMPLE",
            "aws_region": "us-east-1",
        },
    )
    assert rejected.status_code == 400
    assert rejected.json()["detail"] == "bedrock_key"
