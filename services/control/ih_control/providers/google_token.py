"""Exchange a Google service-account key for an access token.

Vertex's OpenAI-compatible endpoint wants ``Authorization: Bearer`` set to an
OAuth token with the ``cloud-platform`` scope. A service-account JSON file is
not that token. The token endpoint is fixed so a key cannot redirect the
exchange.
"""

from __future__ import annotations

import base64
import json
import time
from typing import Any

import httpx
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding
from cryptography.hazmat.primitives.asymmetric.rsa import RSAPrivateKey

TOKEN_URL = "https://oauth2.googleapis.com/token"
_SCOPE = "https://www.googleapis.com/auth/cloud-platform"


class ServiceAccountError(Exception):
    pass


class TokenError(Exception):
    pass


def validate_service_account(parsed: Any) -> dict[str, str]:
    if not isinstance(parsed, dict):
        raise ServiceAccountError("account")
    if parsed.get("type") != "service_account":
        raise ServiceAccountError("account")
    email = parsed.get("client_email")
    private_key = parsed.get("private_key")
    token_uri = parsed.get("token_uri") or TOKEN_URL
    if not isinstance(email, str) or "@" not in email or len(email) > 320:
        raise ServiceAccountError("account")
    if not isinstance(private_key, str) or "BEGIN PRIVATE KEY" not in private_key:
        raise ServiceAccountError("account")
    if token_uri != TOKEN_URL:
        raise ServiceAccountError("account")
    try:
        serialization.load_pem_private_key(private_key.encode("utf-8"), password=None)
    except ValueError as err:
        raise ServiceAccountError("account") from err
    return {"client_email": email, "private_key": private_key}


def resolve_bearer(provider: str, secret: str) -> str:
    """Return the bearer token to send. Non-Vertex secrets pass through."""
    if provider != "vertex_ai" or not secret.lstrip().startswith("{"):
        return secret
    try:
        account = validate_service_account(json.loads(secret))
    except (json.JSONDecodeError, ServiceAccountError) as err:
        raise TokenError("vertex") from err
    return exchange(account)


def exchange(account: dict[str, str]) -> str:
    assertion = _assertion(account["client_email"], account["private_key"])
    try:
        response = httpx.post(
            TOKEN_URL,
            data={
                "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
                "assertion": assertion,
            },
            timeout=15.0,
            follow_redirects=False,
        )
    except httpx.HTTPError as err:
        raise TokenError("vertex") from err
    if response.status_code != 200:
        raise TokenError("vertex")
    try:
        body = response.json()
    except json.JSONDecodeError as err:
        raise TokenError("vertex") from err
    token = body.get("access_token") if isinstance(body, dict) else None
    if not isinstance(token, str) or token == "":
        raise TokenError("vertex")
    return token


def _assertion(email: str, private_key_pem: str) -> str:
    now = int(time.time())
    header = _b64(b'{"alg":"RS256","typ":"JWT"}')
    payload = _b64(
        json.dumps(
            {
                "iss": email,
                "scope": _SCOPE,
                "aud": TOKEN_URL,
                "iat": now,
                "exp": now + 3600,
            },
            separators=(",", ":"),
        ).encode("utf-8")
    )
    signing_input = f"{header}.{payload}".encode("ascii")
    key = serialization.load_pem_private_key(private_key_pem.encode("utf-8"), password=None)
    if not isinstance(key, RSAPrivateKey):
        raise ServiceAccountError("rsa")
    signature = key.sign(signing_input, padding.PKCS1v15(), hashes.SHA256())
    return f"{header}.{payload}.{_b64(signature)}"


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")
