"""OIDC against a local stub: login, callback, session, logout, and the gates."""

import base64
import hashlib
import json
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from joserfc import jwt
from joserfc.jwk import RSAKey
from sqlalchemy import text

from tests.test_phase5_rbac import _call, _ready

CLIENT_ID = "stub-client"
CLIENT_SECRET = "stub-secret"
NEW_PASSWORD = "replacement-password"


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args) -> None:
        return

    def _send(self, status: int, payload: dict | None = None, location: str | None = None) -> None:
        body = b"" if payload is None else json.dumps(payload).encode("utf-8")
        self.send_response(status)
        if location is not None:
            self.send_header("location", location)
        if payload is not None:
            self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def do_GET(self) -> None:
        stub = self.server.stub
        parts = urlsplit(self.path)
        stub.seen.append(("GET", parts.path))
        if parts.path == "/.well-known/openid-configuration":
            self._send(
                200,
                {
                    "issuer": stub.issuer,
                    "authorization_endpoint": f"{stub.issuer}/authorize",
                    "token_endpoint": f"{stub.issuer}/token",
                    "jwks_uri": f"{stub.issuer}/jwks",
                },
            )
            return
        if parts.path == "/jwks":
            public = stub.key.as_dict(private=False)
            public["kid"] = stub.kid
            self._send(200, {"keys": [public]})
            return
        if parts.path == "/authorize":
            query = parse_qs(parts.query)
            code = secrets.token_urlsafe(16)
            stub.codes[code] = {
                "challenge": query["code_challenge"][0],
                "method": query["code_challenge_method"][0],
                "nonce": query["nonce"][0],
                "redirect_uri": query["redirect_uri"][0],
                "client_id": query["client_id"][0],
            }
            redirect = query["redirect_uri"][0]
            self._send(302, None, f"{redirect}?code={code}&state={query['state'][0]}")
            return
        self._send(404, {"error": "not_found"})

    def do_POST(self) -> None:
        stub = self.server.stub
        parts = urlsplit(self.path)
        stub.seen.append(("POST", parts.path))
        if parts.path != "/token":
            self._send(404, {"error": "not_found"})
            return
        length = int(self.headers.get("content-length") or 0)
        form = parse_qs(self.rfile.read(length).decode("utf-8"))
        header = self.headers.get("authorization") or ""
        if not header.lower().startswith("basic "):
            self._send(401, {"error": "client_authentication"})
            return
        client_id, _, client_secret = base64.b64decode(header[6:]).decode("utf-8").partition(":")
        if client_id != stub.client_id or client_secret != stub.client_secret:
            self._send(401, {"error": "client_authentication"})
            return
        saved = stub.codes.pop(form.get("code", [""])[0], None)
        if saved is None:
            self._send(400, {"error": "invalid_grant"})
            return
        verifier = form.get("code_verifier", [""])[0]
        challenge = _b64(hashlib.sha256(verifier.encode("ascii")).digest())
        if saved["method"] != "S256" or challenge != saved["challenge"]:
            self._send(400, {"error": "invalid_grant"})
            return
        if form.get("redirect_uri", [""])[0] != saved["redirect_uri"]:
            self._send(400, {"error": "invalid_grant"})
            return
        now = int(time.time())
        claims = {
            "iss": stub.issuer,
            "aud": saved["client_id"],
            "sub": "stub-subject",
            "iat": now,
            "exp": now + 300,
            "nonce": saved["nonce"],
            "email": stub.email,
            "email_verified": stub.email_verified,
            "name": stub.name,
        }
        token = jwt.encode({"alg": "RS256", "kid": stub.kid}, claims, stub.key)
        self._send(200, {"access_token": "stub-access", "id_token": token, "token_type": "Bearer"})


class Stub:
    def __init__(self) -> None:
        self.key = RSAKey.generate_key(2048)
        self.kid = "stub-key"
        self.client_id = CLIENT_ID
        self.client_secret = CLIENT_SECRET
        self.codes: dict[str, dict] = {}
        self.seen: list[tuple[str, str]] = []
        self.email = "sso@example.com"
        self.email_verified = True
        self.name = "SSO User"
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.server.stub = self
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def issuer(self) -> str:
        host, port = self.server.server_address[:2]
        return f"http://{host}:{port}"

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)


@pytest.fixture
def stub(runtime):
    runtime.settings.allow_insecure_upstream = True
    opened = Stub()
    try:
        yield opened
    finally:
        opened.close()
        runtime.settings.allow_insecure_upstream = False


def _owner(stack):
    client, runtime, password = stack
    csrf = _ready(client, password)
    org = client.get("/api/v1/orgs").json()[0]
    return client, runtime, csrf, org["id"], org["slug"]


def _configure(client, csrf, org_id, stub) -> None:
    response = _call(
        client,
        csrf,
        "PUT",
        f"/api/v1/orgs/{org_id}/idp",
        json={
            "issuer": stub.issuer,
            "client_id": CLIENT_ID,
            "client_secret": CLIENT_SECRET,
        },
    )
    assert response.status_code == 200, response.text


def _authorize(client, stub, slug) -> dict:
    start = client.get("/api/v1/auth/oidc/login", params={"org": slug}, follow_redirects=False)
    assert start.status_code == 302, start.text
    location = start.headers["location"]
    assert location.startswith(f"{stub.issuer}/authorize?"), location
    with httpx.Client(follow_redirects=False, timeout=5.0) as http:
        authorized = http.get(location)
    assert authorized.status_code == 302, authorized.text
    return parse_qs(urlsplit(authorized.headers["location"]).query)


def _login(client, stub, slug):
    query = _authorize(client, stub, slug)
    return client.get(
        "/api/v1/auth/oidc/callback",
        params={"code": query["code"][0], "state": query["state"][0]},
        follow_redirects=False,
    )


def _audit_extra(runtime, action: str) -> dict:
    with runtime.engine.connect() as connection:
        raw = connection.execute(
            text(
                "select metadata from audit_events "
                "where action = :action order by created_at desc"
            ),
            {"action": action},
        ).scalar()
    return raw or {}


def test_login_callback_session_and_logout(stack, stub) -> None:
    client, runtime, csrf, org_id, slug = _owner(stack)
    _configure(client, csrf, org_id, stub)
    stub.email = "owner@example.com"

    callback = _login(client, stub, slug)
    assert callback.status_code == 302, callback.text
    assert callback.headers["location"] == "/"
    assert client.cookies.get("ih_session")
    assert client.cookies.get("ih_csrf")

    me = client.get("/api/v1/me")
    assert me.status_code == 200, me.text
    assert me.json()["email"] == "owner@example.com"
    assert _audit_extra(runtime, "session.login") == {"method": "oidc", "issuer": stub.issuer}

    out = _call(client, client.cookies.get("ih_csrf"), "POST", "/api/v1/logout")
    assert out.status_code == 204, out.text
    assert client.get("/api/v1/me").status_code == 401


def test_a_pending_invitation_is_provisioned_on_first_login(stack, stub) -> None:
    client, _, csrf, org_id, slug = _owner(stack)
    _configure(client, csrf, org_id, stub)
    team_id = client.get(f"/api/v1/orgs/{org_id}/teams").json()[0]["id"]
    _call(
        client,
        csrf,
        "POST",
        f"/api/v1/orgs/{org_id}/invitations",
        json={
            "email": "sso@example.com",
            "org_role": "member",
            "team_id": team_id,
            "team_role": "developer",
        },
    )

    callback = _login(client, stub, slug)
    assert callback.status_code == 302, callback.text
    me = client.get("/api/v1/me").json()
    assert me["email"] == "sso@example.com"
    assert me["org_memberships"] == [{"org_id": org_id, "role": "member"}]
    assert me["team_memberships"] == [{"team_id": team_id, "role": "developer"}]


def test_an_uninvited_address_is_not_provisioned(stack, stub) -> None:
    client, _, csrf, org_id, slug = _owner(stack)
    _configure(client, csrf, org_id, stub)
    stub.email = "stranger@example.com"
    denied = _login(client, stub, slug)
    assert denied.status_code == 403, denied.text
    assert denied.json()["detail"] == "not_provisioned"


def test_an_unverified_email_is_refused(stack, stub) -> None:
    client, _, csrf, org_id, slug = _owner(stack)
    _configure(client, csrf, org_id, stub)
    stub.email = "owner@example.com"
    stub.email_verified = False
    denied = _login(client, stub, slug)
    assert denied.status_code == 403, denied.text
    assert denied.json()["detail"] == "email_unverified"


def test_a_disabled_user_is_refused(stack, stub) -> None:
    client, runtime, csrf, org_id, slug = _owner(stack)
    _configure(client, csrf, org_id, stub)
    stub.email = "owner@example.com"
    with runtime.engine.begin() as connection:
        connection.execute(
            text("update users set disabled_at = now() where email = 'owner@example.com'")
        )
    denied = _login(client, stub, slug)
    assert denied.status_code == 403, denied.text
    assert denied.json()["detail"] == "user_disabled"


def test_a_state_is_usable_once(stack, stub) -> None:
    client, _, csrf, org_id, slug = _owner(stack)
    _configure(client, csrf, org_id, stub)
    stub.email = "owner@example.com"
    query = _authorize(client, stub, slug)
    params = {"code": query["code"][0], "state": query["state"][0]}
    first = client.get("/api/v1/auth/oidc/callback", params=params, follow_redirects=False)
    assert first.status_code == 302, first.text
    second = client.get("/api/v1/auth/oidc/callback", params=params, follow_redirects=False)
    assert second.status_code == 400, second.text
    assert second.json()["detail"] == "oidc_state"


def test_a_denied_login_and_an_unknown_org(stack, stub) -> None:
    client, _, csrf, org_id, slug = _owner(stack)
    _configure(client, csrf, org_id, stub)
    denied = client.get(
        "/api/v1/auth/oidc/callback",
        params={"error": "access_denied", "state": "whatever"},
        follow_redirects=False,
    )
    assert denied.status_code == 400
    assert denied.json()["detail"] == "oidc_denied"
    missing = client.get("/api/v1/auth/oidc/login", params={"org": "nowhere"})
    assert missing.status_code == 404
    assert missing.json()["detail"] == "idp_not_configured"


def test_the_issuer_must_be_reachable_and_not_a_private_address(stack, stub) -> None:
    client, _, csrf, org_id, _ = _owner(stack)
    unreachable = _call(
        client,
        csrf,
        "PUT",
        f"/api/v1/orgs/{org_id}/idp",
        json={
            "issuer": "https://example.com",
            "client_id": CLIENT_ID,
            "client_secret": CLIENT_SECRET,
        },
    )
    assert unreachable.status_code == 422, unreachable.text
    assert unreachable.json()["detail"] == "issuer_discovery"
    private = _call(
        client,
        csrf,
        "PUT",
        f"/api/v1/orgs/{org_id}/idp",
        json={
            "issuer": "http://evil.example",
            "client_id": CLIENT_ID,
            "client_secret": CLIENT_SECRET,
        },
    )
    assert private.status_code == 422, private.text
    assert private.json()["detail"] == "issuer"
    assert client.get(f"/api/v1/orgs/{org_id}/idp").status_code == 404


def test_sso_required_refuses_a_password_and_clears_with_the_idp(stack, stub) -> None:
    client, _, csrf, org_id, slug = _owner(stack)
    early = _call(client, csrf, "PATCH", f"/api/v1/orgs/{org_id}", json={"sso_required": True})
    assert early.status_code == 409, early.text
    assert early.json()["detail"] == "idp_required"

    _configure(client, csrf, org_id, stub)
    enabled = _call(client, csrf, "PATCH", f"/api/v1/orgs/{org_id}", json={"sso_required": True})
    assert enabled.status_code == 200, enabled.text
    assert enabled.json()["sso_required"] is True

    refused = client.post(
        "/api/v1/login", json={"email": "owner@example.com", "password": NEW_PASSWORD}
    )
    assert refused.status_code == 403, refused.text
    assert refused.json()["detail"] == "sso_required"

    stub.email = "owner@example.com"
    assert _login(client, stub, slug).status_code == 302

    removed = _call(client, client.cookies.get("ih_csrf"), "DELETE", f"/api/v1/orgs/{org_id}/idp")
    assert removed.status_code == 204, removed.text
    assert client.get("/api/v1/orgs").json()[0]["sso_required"] is False
    assert client.get(f"/api/v1/orgs/{org_id}/idp").status_code == 404
    assert (
        client.post(
            "/api/v1/login", json={"email": "owner@example.com", "password": NEW_PASSWORD}
        ).status_code
        == 200
    )
