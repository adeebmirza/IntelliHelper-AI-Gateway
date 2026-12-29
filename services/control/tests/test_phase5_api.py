"""Control-plane flows that Postgres has to enforce."""

import uuid
from urllib.parse import quote

from sqlalchemy import text

from ih_control.tokens import b64_decode
from tests.test_phase5_rbac import _path_id


def _login(client, email: str, password: str) -> str:
    response = client.post("/api/v1/login", json={"email": email, "password": password})
    assert response.status_code == 200, response.text
    assert "access-control-allow-origin" not in {name.lower() for name in response.headers}
    token = client.cookies.get("ih_csrf")
    assert token
    return token


def _call(client, csrf: str, method: str, path: str, **kwargs):
    headers = dict(kwargs.pop("headers", {}))
    if method != "GET":
        headers["X-CSRF-Token"] = csrf
    return client.request(method, path, headers=headers, **kwargs)


def test_bootstrap_login_and_forced_password_change(stack, capsys) -> None:
    client, runtime, password = stack
    out, err = capsys.readouterr()
    assert password not in out
    assert password not in err
    csrf = _login(client, "owner@example.com", password)
    blocked = _call(
        client,
        csrf,
        "PATCH",
        "/api/v1/orgs/00000000-0000-0000-0000-000000000099",
        json={"name": "x"},
    )
    assert blocked.status_code == 403
    assert blocked.json()["detail"] == "password change required"
    changed = _call(
        client,
        csrf,
        "POST",
        "/api/v1/me/password",
        json={"current_password": password, "new_password": "replacement-password"},
    )
    assert changed.status_code == 200
    assert changed.json()["must_change_password"] is False
    me = client.get("/api/v1/me")
    assert me.status_code == 200
    assert me.json()["must_change_password"] is False
    assert runtime.settings.bootstrap_password_path.stat().st_mode & 0o777 == 0o600


def test_key_credential_and_inference_prefix(stack) -> None:
    client, runtime, password = stack
    csrf = _login(client, "owner@example.com", password)
    _call(
        client,
        csrf,
        "POST",
        "/api/v1/me/password",
        json={"current_password": password, "new_password": "replacement-password"},
    )
    me = client.get("/api/v1/me").json()
    org_id = me["org_memberships"][0]["org_id"]
    teams = client.get(f"/api/v1/orgs/{org_id}/teams")
    assert teams.status_code == 200
    team_id = teams.json()[0]["id"]
    created = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/teams/{team_id}/projects",
        json={"name": "App", "slug": "app", "environment": "development"},
    )
    assert created.status_code == 201, created.text
    project_id = created.json()["id"]
    assert created.json()["environment"] == "development"
    issued = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/projects/{project_id}/keys",
        json={"name": "ci", "expires_at": None, "model_allowlist": ["chat"]},
    )
    assert issued.status_code == 201, issued.text
    body = issued.json()
    assert body["prefix"] == "ihk_test_"
    assert body["token"].startswith("ihk_test_")
    assert len(b64_decode(body["id"], 16) or b"") == 16
    listed = client.get(f"/api/v1/projects/{project_id}/keys")
    assert body["token"] not in listed.text
    assert "secret_hash" not in listed.text
    key_id = listed.json()[0]["id"]
    patched = _call(
        client,
        csrf,
        "PATCH",
        f"/api/v1/keys/{_path_id(key_id)}",
        json={"model_allowlist": ["chat", "chat"]},
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["model_allowlist"] == ["chat"]
    cleared = _call(
        client,
        csrf,
        "PATCH",
        f"/api/v1/keys/{_path_id(key_id)}",
        json={"model_allowlist": []},
    )
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["model_allowlist"] is None
    budget = _call(
        client,
        csrf,
        "PUT",
        "/api/v1/budgets",
        json={
            "scope_type": "key",
            "scope_id": key_id,
            "period": "month",
            "amount_micro_usd": 10_000_000,
        },
    )
    assert budget.status_code == 200, budget.text
    budgets = client.get("/api/v1/budgets", params={"scope_type": "key", "scope_id": key_id})
    assert budgets.status_code == 200, budgets.text
    assert budgets.json()[0]["amount_micro_usd"] == 10_000_000
    columns = runtime.engine.connect().execute(
        text(
            "select column_name from information_schema.columns "
            "where table_name = 'virtual_keys' and column_name = 'environment'"
        )
    )
    assert list(columns) == []
    secret = "provider-secret-plaintext"
    credential = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/orgs/{org_id}/credentials",
        json={
            "name": "openai",
            "provider": "openai",
            "base_url": "https://example.com/v1",
            "secret": secret,
            "anthropic_version_default": None,
        },
    )
    assert credential.status_code == 201, credential.text
    assert secret not in credential.text
    for field in ("ciphertext", "nonce", "dek_wrapped"):
        assert field not in credential.json()
    again = client.get(f"/api/v1/orgs/{org_id}/credentials")
    assert secret not in again.text
    rejected = client.get("/api/v1/me", headers={"Authorization": "Bearer ihk_test_AAAA_BBBB"})
    assert rejected.status_code == 401
    blocked = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/orgs/{org_id}/credentials",
        json={
            "name": "meta",
            "provider": "openai",
            "base_url": "https://evil.example/v1",
            "secret": secret,
        },
    )
    assert blocked.status_code == 400


def test_invitation_is_how_the_second_user_is_created(stack) -> None:
    client, _runtime, password = stack
    csrf = _login(client, "owner@example.com", password)
    _call(
        client,
        csrf,
        "POST",
        "/api/v1/me/password",
        json={"current_password": password, "new_password": "replacement-password"},
    )
    me = client.get("/api/v1/me").json()
    org_id = me["org_memberships"][0]["org_id"]
    missing = client.post("/api/v1/users", json={"email": "new@example.com"})
    assert missing.status_code == 404
    invited = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/orgs/{org_id}/invitations",
        json={
            "email": "second@example.com",
            "org_role": "member",
            "team_id": None,
            "team_role": None,
        },
    )
    assert invited.status_code == 201, invited.text
    token = invited.json()["token"]
    accepted = client.post(
        f"/api/v1/invitations/{invited.json()['id']}/accept",
        json={"token": token, "name": "Second", "password": "second-password-ok"},
    )
    assert accepted.status_code == 200, accepted.text
    assert "ih_session" not in accepted.cookies
    logged = client.post(
        "/api/v1/login",
        json={"email": "second@example.com", "password": "second-password-ok"},
    )
    assert logged.status_code == 200


def test_virtual_key_foreign_key_rejects_a_mismatched_org(stack) -> None:
    client, runtime, password = stack
    csrf = _login(client, "owner@example.com", password)
    _call(
        client,
        csrf,
        "POST",
        "/api/v1/me/password",
        json={"current_password": password, "new_password": "replacement-password"},
    )
    me = client.get("/api/v1/me").json()
    user_id = me["id"]
    org_id = me["org_memberships"][0]["org_id"]
    team_id = client.get(f"/api/v1/orgs/{org_id}/teams").json()[0]["id"]
    project = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/teams/{team_id}/projects",
        json={"name": "App", "slug": "app", "environment": "production"},
    ).json()
    other = str(uuid.uuid4())
    failed = False
    with runtime.engine.connect() as conn:
        transaction = conn.begin()
        try:
            conn.execute(
                text(
                    "insert into virtual_keys (id, org_id, team_id, project_id, name, key_prefix, "
                    "secret_hash, created_by, created_at) values (:id, :org, :team, :project, "
                    "'bad', 'ihk_live_', :secret, :user, now())"
                ),
                {
                    "id": b"\x01" * 16,
                    "org": other,
                    "team": team_id,
                    "project": project["id"],
                    "secret": b"\x02" * 32,
                    "user": user_id,
                },
            )
            transaction.commit()
        except Exception:
            transaction.rollback()
            failed = True
    assert failed


def test_admin_key_is_returned_once_and_cannot_delete_the_org(stack) -> None:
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
        f"/api/v1/orgs/{org_id}/admin-keys",
        json={"name": "ci", "expires_at": None},
    )
    assert created.status_code == 201, created.text
    token = created.json()["token"]
    assert token.startswith("ihk_admin_")
    listed = client.get(f"/api/v1/orgs/{org_id}/admin-keys")
    assert token not in listed.text
    assert "secret_hash" not in listed.text
    removed = client.delete(
        f"/api/v1/orgs/{org_id}",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert removed.status_code == 403
    quoted = quote(created.json()["id"], safe="")
    assert "/" not in quoted


def test_password_change_drops_other_sessions(stack) -> None:
    client, _runtime, password = stack
    csrf = _login(client, "owner@example.com", password)
    changed = _call(
        client,
        csrf,
        "POST",
        "/api/v1/me/password",
        json={"current_password": password, "new_password": "replacement-password"},
    )
    assert changed.status_code == 200, changed.text
    other = client.__class__(client.app)
    _login(other, "owner@example.com", "replacement-password")
    assert other.get("/api/v1/me").status_code == 200
    again = _call(
        client,
        csrf,
        "POST",
        "/api/v1/me/password",
        json={"current_password": "replacement-password", "new_password": "another-password-1"},
    )
    assert again.status_code == 200, again.text
    assert client.get("/api/v1/me").status_code == 200
    assert other.get("/api/v1/me").status_code == 401
    other.close()


def test_past_expiry_empty_limit_and_unknown_provider_are_rejected(stack) -> None:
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
    team_id = client.get(f"/api/v1/orgs/{org_id}/teams").json()[0]["id"]
    project = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/teams/{team_id}/projects",
        json={"name": "App", "slug": "app", "environment": "development"},
    )
    assert project.status_code == 201, project.text
    expired = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/projects/{project.json()['id']}/keys",
        json={"name": "old", "expires_at": "2000-01-01T00:00:00Z"},
    )
    assert expired.status_code == 422, expired.text
    empty = _call(
        client,
        csrf,
        "PUT",
        "/api/v1/rate-limits",
        json={
            "scope_type": "org",
            "scope_id": org_id,
            "rpm": None,
            "tpm": None,
            "max_concurrent": None,
        },
    )
    assert empty.status_code == 422, empty.text
    price = _call(
        client,
        csrf,
        "PUT",
        f"/api/v1/orgs/{org_id}/prices",
        json={"provider": "not-a-provider", "provider_model": "m", "capability": "text.chat"},
    )
    assert price.status_code == 422, price.text


def test_login_rate_limit(stack) -> None:
    client, _runtime, _password = stack
    for _ in range(5):
        response = client.post(
            "/api/v1/login",
            json={"email": "owner@example.com", "password": "wrong-password-value"},
        )
        assert response.status_code == 401
    blocked = client.post(
        "/api/v1/login",
        json={"email": "owner@example.com", "password": "wrong-password-value"},
    )
    assert blocked.status_code == 429


def test_last_owner_cannot_be_removed(stack) -> None:
    client, _runtime, password = stack
    csrf = _login(client, "owner@example.com", password)
    _call(
        client,
        csrf,
        "POST",
        "/api/v1/me/password",
        json={"current_password": password, "new_password": "replacement-password"},
    )
    me = client.get("/api/v1/me").json()
    org_id = me["org_memberships"][0]["org_id"]
    user_id = me["id"]
    response = _call(client, csrf, "DELETE", f"/api/v1/orgs/{org_id}/memberships/{user_id}")
    assert response.status_code == 409


def test_inviting_an_org_member_adds_them_to_the_team(stack) -> None:
    client, _runtime, password = stack
    csrf = _login(client, "owner@example.com", password)
    _call(
        client,
        csrf,
        "POST",
        "/api/v1/me/password",
        json={"current_password": password, "new_password": "replacement-password"},
    )
    me = client.get("/api/v1/me").json()
    org_id = me["org_memberships"][0]["org_id"]
    team_id = client.get(f"/api/v1/orgs/{org_id}/teams").json()[0]["id"]
    invited = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/orgs/{org_id}/invitations",
        json={
            "email": "second@example.com",
            "org_role": "member",
            "team_id": None,
            "team_role": None,
        },
    )
    assert invited.status_code == 201, invited.text
    accepted = client.post(
        f"/api/v1/invitations/{invited.json()['id']}/accept",
        json={"token": invited.json()["token"], "name": "Second", "password": "second-password-ok"},
    )
    assert accepted.status_code == 200, accepted.text
    added = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/orgs/{org_id}/invitations",
        json={
            "email": "second@example.com",
            "org_role": "member",
            "team_id": team_id,
            "team_role": "developer",
        },
    )
    assert added.status_code == 201, added.text
    body = added.json()
    assert body["token"] is None
    assert body["user_id"] == accepted.json()["user_id"]
    members = client.get(f"/api/v1/teams/{team_id}/members").json()
    assert {
        "user_id": body["user_id"],
        "email": "second@example.com",
        "role": "developer",
    } in members


def test_existing_account_joins_a_team_with_its_password(stack) -> None:
    client, _runtime, password = stack
    csrf = _login(client, "owner@example.com", password)
    _call(
        client,
        csrf,
        "POST",
        "/api/v1/me/password",
        json={"current_password": password, "new_password": "replacement-password"},
    )
    me = client.get("/api/v1/me").json()
    org_id = me["org_memberships"][0]["org_id"]
    team_id = client.get(f"/api/v1/orgs/{org_id}/teams").json()[0]["id"]
    invited = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/orgs/{org_id}/invitations",
        json={
            "email": "second@example.com",
            "org_role": "member",
            "team_id": None,
            "team_role": None,
        },
    )
    token = invited.json()["token"]
    accepted = client.post(
        f"/api/v1/invitations/{invited.json()['id']}/accept",
        json={"token": token, "name": "Second", "password": "second-password-ok"},
    )
    assert accepted.status_code == 200, accepted.text
    user_id = accepted.json()["user_id"]
    removed = _call(client, csrf, "DELETE", f"/api/v1/orgs/{org_id}/memberships/{user_id}")
    assert removed.status_code == 204, removed.text
    again = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/orgs/{org_id}/invitations",
        json={
            "email": "second@example.com",
            "org_role": "member",
            "team_id": team_id,
            "team_role": "viewer",
        },
    )
    assert again.status_code == 201, again.text
    assert again.json()["token"]
    joined = client.post(
        f"/api/v1/invitations/{again.json()['id']}/accept",
        json={"token": again.json()["token"], "name": "Ignored", "password": "second-password-ok"},
    )
    assert joined.status_code == 200, joined.text
    assert joined.json()["user_id"] == user_id
    members = client.get(f"/api/v1/teams/{team_id}/members").json()
    assert {"user_id": user_id, "email": "second@example.com", "role": "viewer"} in members
