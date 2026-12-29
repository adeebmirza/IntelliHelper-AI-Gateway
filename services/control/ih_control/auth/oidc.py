"""OIDC authorization code flow with PKCE. One issuer per org.

Every URL fetched here is checked against the private-address list
immediately before the request, and no response is followed to another host.
"""

import base64
import hashlib
import json
import os
from dataclasses import dataclass
from typing import Any, cast
from urllib.parse import urlencode, urlsplit

import httpx
from joserfc import jwt
from joserfc.errors import JoseError
from joserfc.jwk import KeySet

from ih_control.ssrf import SsrfError, normalize_base_url
from ih_control.tokens import sha256

STATE_TTL_S = 300
TIMEOUT_S = 5.0
ALGORITHMS = ("RS256", "RS384", "RS512", "PS256", "ES256", "ES384")


class OidcError(Exception):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


@dataclass(frozen=True)
class Provider:
    issuer: str
    authorization_endpoint: str
    token_endpoint: str
    jwks_uri: str


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def new_state() -> str:
    return _b64(os.urandom(32))


def new_nonce() -> str:
    return _b64(os.urandom(32))


def new_verifier() -> str:
    return _b64(os.urandom(32))


def challenge_for(verifier: str) -> str:
    return _b64(hashlib.sha256(verifier.encode("ascii")).digest())


def state_key(state: str) -> str:
    return f"ih:oidc:state:{sha256(state.encode('ascii')).hex()}"


def save_state(redis, state: str, payload: dict) -> None:
    redis.setex(state_key(state), STATE_TTL_S, json.dumps(payload))


def take_state(redis, state: str) -> dict | None:
    """Read and delete. A state is usable once."""
    key = state_key(state)
    raw = redis.get(key)
    redis.delete(key)
    if raw is None:
        return None
    try:
        payload = json.loads(raw)
    except ValueError:
        return None
    return payload if isinstance(payload, dict) else None


def _check(url: str, *, allow_insecure: bool, resolve) -> None:
    try:
        normalize_base_url(url, allow_insecure=allow_insecure, resolve=resolve)
    except SsrfError as err:
        raise OidcError("endpoint") from err


def _fetch(client: httpx.Client, url: str, *, allow_insecure: bool, resolve) -> dict:
    _check(url, allow_insecure=allow_insecure, resolve=resolve)
    try:
        response = client.get(url)
    except httpx.HTTPError as err:
        raise OidcError("unreachable") from err
    if response.status_code != 200:
        raise OidcError("unreachable")
    try:
        document = response.json()
    except ValueError as err:
        raise OidcError("document") from err
    if not isinstance(document, dict):
        raise OidcError("document")
    return document


def discover(client: httpx.Client, issuer: str, *, allow_insecure: bool, resolve) -> Provider:
    document = _fetch(
        client,
        f"{issuer.rstrip('/')}/.well-known/openid-configuration",
        allow_insecure=allow_insecure,
        resolve=resolve,
    )
    if document.get("issuer") != issuer:
        raise OidcError("issuer_mismatch")
    scheme = urlsplit(issuer).scheme
    endpoints: dict[str, str] = {}
    for name in ("authorization_endpoint", "token_endpoint", "jwks_uri"):
        value = document.get(name)
        if not isinstance(value, str) or not value:
            raise OidcError("discovery")
        parts = urlsplit(value)
        if parts.scheme != scheme or not parts.netloc:
            raise OidcError("discovery")
        endpoints[name] = value
    return Provider(issuer=issuer, **endpoints)


def authorize_url(
    provider: Provider,
    *,
    client_id: str,
    redirect_uri: str,
    state: str,
    nonce: str,
    challenge: str,
    scopes: str,
) -> str:
    query = urlencode(
        {
            "response_type": "code",
            "client_id": client_id,
            "redirect_uri": redirect_uri,
            "scope": scopes,
            "state": state,
            "nonce": nonce,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
    )
    separator = "&" if urlsplit(provider.authorization_endpoint).query else "?"
    return f"{provider.authorization_endpoint}{separator}{query}"


def exchange(
    client: httpx.Client,
    provider: Provider,
    *,
    client_id: str,
    client_secret: str,
    code: str,
    verifier: str,
    redirect_uri: str,
    allow_insecure: bool,
    resolve,
) -> str:
    _check(provider.token_endpoint, allow_insecure=allow_insecure, resolve=resolve)
    try:
        response = client.post(
            provider.token_endpoint,
            data={
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": redirect_uri,
                "code_verifier": verifier,
            },
            auth=(client_id, client_secret),
        )
    except httpx.HTTPError as err:
        raise OidcError("token") from err
    if response.status_code != 200:
        raise OidcError("token")
    try:
        document = response.json()
    except ValueError as err:
        raise OidcError("token") from err
    id_token = document.get("id_token") if isinstance(document, dict) else None
    if not isinstance(id_token, str) or not id_token:
        raise OidcError("token")
    return id_token


def verify_id_token(
    client: httpx.Client,
    provider: Provider,
    id_token: str,
    *,
    client_id: str,
    nonce: str,
    now: int,
    allow_insecure: bool,
    resolve,
) -> dict:
    document = _fetch(client, provider.jwks_uri, allow_insecure=allow_insecure, resolve=resolve)
    try:
        key_set = KeySet.import_key_set(cast(Any, document))
        token = jwt.decode(id_token, key_set, algorithms=list(ALGORITHMS))
    except (JoseError, ValueError, TypeError) as err:
        raise OidcError("id_token") from err
    registry = jwt.JWTClaimsRegistry(
        now=now,
        leeway=60,
        iss={"essential": True, "value": provider.issuer},
        aud={"essential": True, "value": client_id},
        exp={"essential": True},
        sub={"essential": True},
        nonce={"essential": True, "value": nonce},
    )
    try:
        registry.validate(token.claims)
    except (JoseError, ValueError) as err:
        raise OidcError("id_token") from err
    return token.claims
