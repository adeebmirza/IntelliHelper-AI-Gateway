"""One request per RBAC `no` cell, plus the cross-org and cross-team cases."""

import base64

from fastapi.testclient import TestClient

from ih_control.auth.rbac import MATRIX
from ih_control.main import create_app

_COLUMNS = ("owner", "admin", "billing", "team_admin", "developer", "viewer", "admin_key")


def _path_id(value: str) -> str:
    """A base64 id in a path goes URL-safe and unpadded, or a `/` breaks routing."""
    raw = base64.b64decode(value, validate=True)
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _login(client: TestClient, email: str, password: str) -> str:
    response = client.post("/api/v1/login", json={"email": email, "password": password})
    assert response.status_code == 200, response.text
    return client.cookies.get("ih_csrf")


def _call(client, csrf, method, path, **kwargs):
    headers = dict(kwargs.pop("headers", {}))
    if csrf is not None and method != "GET":
        headers["X-CSRF-Token"] = csrf
    return client.request(method, path, headers=headers, **kwargs)


def _ready(client, password: str):
    csrf = _login(client, "owner@example.com", password)
    _call(
        client,
        csrf,
        "POST",
        "/api/v1/me/password",
        json={"current_password": password, "new_password": "replacement-password"},
    )
    return _login(client, "owner@example.com", "replacement-password")


def test_no_cells_cross_org_and_cross_team(stack) -> None:
    owner_http, runtime, password = stack
    app = create_app(runtime)
    owner = owner_http
    csrf = _ready(owner, password)
    me = owner.get("/api/v1/me").json()
    org_id = me["org_memberships"][0]["org_id"]
    team_id = owner.get(f"/api/v1/orgs/{org_id}/teams").json()[0]["id"]
    dev = _call(
        owner,
        csrf,
        "POST",
        f"/api/v1/teams/{team_id}/projects",
        json={"name": "Dev", "slug": "dev", "environment": "development"},
    ).json()
    prod = _call(
        owner,
        csrf,
        "POST",
        f"/api/v1/teams/{team_id}/projects",
        json={"name": "Prod", "slug": "prod", "environment": "production"},
    ).json()
    other_team = _call(
        owner, csrf, "POST", f"/api/v1/orgs/{org_id}/teams", json={"name": "Other", "slug": "other"}
    ).json()
    other_project = _call(
        owner,
        csrf,
        "POST",
        f"/api/v1/teams/{other_team['id']}/projects",
        json={"name": "Other", "slug": "other", "environment": "development"},
    ).json()
    credential = _call(
        owner,
        csrf,
        "POST",
        f"/api/v1/orgs/{org_id}/credentials",
        json={
            "name": "openai",
            "provider": "openai",
            "base_url": "https://example.com/v1",
            "secret": "provider-secret-plaintext",
        },
    )
    assert credential.status_code == 201, credential.text
    deployment = _call(
        owner,
        csrf,
        "POST",
        f"/api/v1/orgs/{org_id}/deployments",
        json={
            "credential_id": credential.json()["id"],
            "provider_model": "gpt-4.1-mini",
            "capability": "text.chat",
        },
    )
    assert deployment.status_code == 201, deployment.text
    key = _call(
        owner,
        csrf,
        "POST",
        f"/api/v1/projects/{dev['id']}/keys",
        json={"name": "k", "expires_at": None, "model_allowlist": None},
    )
    assert key.status_code == 201, key.text
    admin = _call(
        owner,
        csrf,
        "POST",
        f"/api/v1/orgs/{org_id}/admin-keys",
        json={"name": "ci", "expires_at": None},
    )
    assert admin.status_code == 201, admin.text

    def invite(email: str, org_role: str, team_role: str | None):
        body = {
            "email": email,
            "org_role": org_role,
            "team_id": team_id if team_role else None,
            "team_role": team_role,
        }
        created = _call(owner, csrf, "POST", f"/api/v1/orgs/{org_id}/invitations", json=body)
        assert created.status_code == 201, created.text
        accepted = owner.post(
            f"/api/v1/invitations/{created.json()['id']}/accept",
            json={
                "token": created.json()["token"],
                "name": email,
                "password": "member-password-ok",
            },
        )
        assert accepted.status_code == 200, accepted.text

    invite("admin@example.com", "admin", None)
    invite("billing@example.com", "billing", None)
    invite("lead@example.com", "member", "team_admin")
    invite("dev@example.com", "member", "developer")
    invite("view@example.com", "member", "viewer")

    clients = {"owner": (owner, csrf)}
    passwords = {
        "admin": "admin@example.com",
        "billing": "billing@example.com",
        "team_admin": "lead@example.com",
        "developer": "dev@example.com",
        "viewer": "view@example.com",
    }
    for role, email in passwords.items():
        http = TestClient(app)
        clients[role] = (http, _login(http, email, "member-password-ok"))
    admin_http = TestClient(app)

    def hit(role: str, method: str, path: str, **kwargs):
        if role == "admin_key":
            return admin_http.request(
                method, path, headers={"Authorization": f"Bearer {admin.json()['token']}"}, **kwargs
            )
        http, token = clients[role]
        return _call(http, token, method, path, **kwargs)

    dev_id = dev["id"]
    prod_id = prod["id"]
    key_id = _path_id(key.json()["id"])
    admin_id = _path_id(admin.json()["id"])
    routes = {
        "org.update": ("PATCH", f"/api/v1/orgs/{org_id}", {"json": {"name": "Renamed"}}),
        "org.delete": ("DELETE", f"/api/v1/orgs/{org_id}", {}),
        "team.create": (
            "POST",
            f"/api/v1/orgs/{org_id}/teams",
            {"json": {"name": "N", "slug": "n"}},
        ),
        "team.read": ("GET", f"/api/v1/orgs/{org_id}/teams", {}),
        "team.update": ("PATCH", f"/api/v1/teams/{team_id}", {"json": {"name": "Renamed"}}),
        "team.delete": ("DELETE", f"/api/v1/teams/{team_id}", {}),
        "team.member.manage": (
            "POST",
            f"/api/v1/teams/{team_id}/members",
            {"json": {"user_id": me["id"], "role": "viewer"}},
        ),
        "project.create": (
            "POST",
            f"/api/v1/teams/{team_id}/projects",
            {"json": {"name": "P", "slug": "p", "environment": "development"}},
        ),
        "project.read": ("GET", f"/api/v1/teams/{team_id}/projects", {}),
        "project.update": ("PATCH", f"/api/v1/projects/{dev_id}", {"json": {"name": "Renamed"}}),
        "project.delete": ("DELETE", f"/api/v1/projects/{dev_id}", {}),
        "key.create": (
            "POST",
            f"/api/v1/projects/{dev_id}/keys",
            {"json": {"name": "n", "expires_at": None, "model_allowlist": None}},
        ),
        "key.create_production": (
            "POST",
            f"/api/v1/projects/{prod_id}/keys",
            {"json": {"name": "n", "expires_at": None, "model_allowlist": None}},
        ),
        "key.read": ("GET", f"/api/v1/projects/{dev_id}/keys", {}),
        "key.revoke": ("POST", f"/api/v1/keys/{key_id}/revoke", {}),
        "credential.create": (
            "POST",
            f"/api/v1/orgs/{org_id}/credentials",
            {
                "json": {
                    "name": "other",
                    "provider": "openai",
                    "base_url": "https://example.com/v1",
                    "secret": "provider-secret-plaintext",
                }
            },
        ),
        "credential.read": ("GET", f"/api/v1/orgs/{org_id}/credentials", {}),
        "credential.delete": ("DELETE", f"/api/v1/credentials/{credential.json()['id']}", {}),
        "deployment.read": ("GET", f"/api/v1/orgs/{org_id}/deployments", {}),
        "deployment.write": (
            "POST",
            f"/api/v1/orgs/{org_id}/deployments",
            {
                "json": {
                    "credential_id": credential.json()["id"],
                    "provider_model": "gpt-4.1-mini",
                    "capability": "text.chat",
                }
            },
        ),
        "policy.read": ("GET", f"/api/v1/orgs/{org_id}/routes", {}),
        "policy.write": (
            "PUT",
            f"/api/v1/projects/{dev_id}/routes/chat",
            {
                "json": {
                    "capability": "text.chat",
                    "strategy": "priority",
                    "max_attempts": 1,
                    "per_try_timeout_ms": 1000,
                    "total_timeout_ms": 1000,
                    "targets": [
                        {"position": 0, "deployment_id": deployment.json()["id"], "weight": 1}
                    ],
                }
            },
        ),
        "policy.write_production": (
            "PUT",
            f"/api/v1/projects/{prod_id}/routes/chat",
            {
                "json": {
                    "capability": "text.chat",
                    "strategy": "priority",
                    "max_attempts": 1,
                    "per_try_timeout_ms": 1000,
                    "total_timeout_ms": 1000,
                    "targets": [
                        {"position": 0, "deployment_id": deployment.json()["id"], "weight": 1}
                    ],
                }
            },
        ),
        "budget.read": ("GET", f"/api/v1/budgets?scope_type=team&scope_id={team_id}", {}),
        "budget.write": (
            "PUT",
            "/api/v1/budgets",
            {
                "json": {
                    "scope_type": "team",
                    "scope_id": team_id,
                    "period": "day",
                    "amount_micro_usd": 1,
                }
            },
        ),
        "rate_limit.read": ("GET", f"/api/v1/rate-limits?scope_type=team&scope_id={team_id}", {}),
        "rate_limit.write": (
            "PUT",
            "/api/v1/rate-limits",
            {
                "json": {
                    "scope_type": "team",
                    "scope_id": team_id,
                    "rpm": 10,
                    "tpm": None,
                    "max_concurrent": None,
                }
            },
        ),
        "price.read": ("GET", f"/api/v1/orgs/{org_id}/prices", {}),
        "price.write": (
            "PUT",
            f"/api/v1/orgs/{org_id}/prices",
            {
                "json": {
                    "provider": "openai",
                    "provider_model": "gpt-4.1-mini",
                    "capability": "text.chat",
                    "input_micro_usd_per_mtok": 1,
                    "output_micro_usd_per_mtok": 1,
                    "cache_read_micro_usd_per_mtok": 0,
                    "cache_write_micro_usd_per_mtok": 0,
                }
            },
        ),
        "usage.read": ("GET", f"/api/v1/orgs/{org_id}/usage", {}),
        "request.read": ("GET", f"/api/v1/orgs/{org_id}/requests", {}),
        "audit.read": ("GET", f"/api/v1/orgs/{org_id}/audit", {}),
        "membership.manage": (
            "POST",
            f"/api/v1/orgs/{org_id}/memberships",
            {"json": {"user_id": me["id"], "role": "admin"}},
        ),
        "invitation.create": (
            "POST",
            f"/api/v1/orgs/{org_id}/invitations",
            {
                "json": {
                    "email": "x@example.com",
                    "org_role": "member",
                    "team_id": team_id,
                    "team_role": "viewer",
                }
            },
        ),
        "admin_key.create": (
            "POST",
            f"/api/v1/orgs/{org_id}/admin-keys",
            {"json": {"name": "no", "expires_at": None}},
        ),
        "admin_key.revoke": ("POST", f"/api/v1/admin-keys/{admin_id}/revoke", {}),
    }

    for permission, cells in MATRIX.items():
        if permission not in routes:
            continue
        method, path, options = routes[permission]
        for index, cell in enumerate(cells):
            if cell != "no":
                continue
            role = _COLUMNS[index]
            response = hit(role, method, path, **options)
            if permission == "usage.read" and MATRIX["usage.read_cost_only"][index] == "yes":
                assert response.status_code == 200, (
                    role,
                    permission,
                    response.status_code,
                    response.text,
                )
                assert "request_id" not in response.text
            else:
                assert response.status_code == 403, (
                    role,
                    permission,
                    response.status_code,
                    response.text,
                )

    foreign = "00000000-0000-4000-8000-0000000000bb"
    with runtime.engine.begin() as conn:
        from sqlalchemy import text

        conn.execute(
            text(
                "insert into organizations "
                "(id, name, slug, request_body_retention, created_at, updated_at) "
                "values (:id, 'Other', 'other-org', 'off', now(), now())"
            ),
            {"id": foreign},
        )
    cross = hit("owner", "PATCH", f"/api/v1/orgs/{foreign}", json={"name": "nope"})
    assert cross.status_code == 403
    developer_cross = hit("developer", "GET", f"/api/v1/projects/{other_project['id']}/keys")
    assert developer_cross.status_code == 403
    production = hit(
        "developer",
        "PUT",
        f"/api/v1/projects/{prod_id}/routes/chat",
        json=routes["policy.write_production"][2]["json"],
    )
    assert production.status_code == 403
    granted = hit(
        "admin_key",
        "POST",
        f"/api/v1/orgs/{org_id}/memberships",
        json={"user_id": me["id"], "role": "owner"},
    )
    assert granted.status_code == 403
