"""Phase 9: audit and request-metadata reads, retention opt-in, and partitions."""

import json
import uuid
from datetime import date, datetime, timedelta, timezone

from sqlalchemy import text

from ih_control.tokens import b64_decode
from ih_control.usage.partitions import ensure_partitions
from tests.test_phase5_rbac import _call, _login, _path_id, _ready

MEMBER_PASSWORD = "member-password-ok"


def _team_and_project(client, csrf, org_id: str, name: str, slug: str):
    team = _call(
        client, csrf, "POST", f"/api/v1/orgs/{org_id}/teams", json={"name": name, "slug": slug}
    ).json()
    project = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/teams/{team['id']}/projects",
        json={"name": name, "slug": slug, "environment": "development"},
    ).json()
    return team, project


def _key(client, csrf, project_id: str):
    created = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/projects/{project_id}/keys",
        json={"name": "k", "expires_at": None, "model_allowlist": None},
    )
    assert created.status_code == 201, created.text
    return created.json()


def _invite(
    client,
    csrf,
    org_id: str,
    email: str,
    org_role: str = "member",
    team_id: str | None = None,
    team_role: str | None = None,
) -> None:
    created = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/orgs/{org_id}/invitations",
        json={
            "email": email,
            "org_role": org_role,
            "team_id": team_id,
            "team_role": team_role,
        },
    )
    assert created.status_code == 201, created.text
    accepted = client.post(
        f"/api/v1/invitations/{created.json()['id']}/accept",
        json={"token": created.json()["token"], "name": email, "password": MEMBER_PASSWORD},
    )
    assert accepted.status_code == 200, accepted.text


def _member(client, email: str):
    other = client.__class__(client.app)
    return other, _login(other, email, MEMBER_PASSWORD)


def test_mutations_write_audit_rows_without_secrets(stack) -> None:
    client, runtime, password = stack
    csrf = _ready(client, password)
    org_id = client.get("/api/v1/me").json()["org_memberships"][0]["org_id"]
    team, project = _team_and_project(client, csrf, org_id, "Audit", "audit")
    key = _key(client, csrf, project["id"])
    revoked = _call(client, csrf, "POST", f"/api/v1/keys/{_path_id(key['id'])}/revoke")
    assert revoked.status_code == 200, revoked.text
    policy = _call(
        client,
        csrf,
        "PUT",
        "/api/v1/rate-limits",
        json={
            "scope_type": "team",
            "scope_id": team["id"],
            "rpm": 10,
            "tpm": None,
            "max_concurrent": None,
        },
    )
    assert policy.status_code == 200, policy.text
    _login(client, "owner@example.com", "replacement-password")
    with runtime.engine.begin() as connection:
        rows = (
            connection.execute(text("select action, metadata from audit_events"))
            .mappings()
            .all()
        )
    actions = {row["action"] for row in rows}
    assert {"key.create", "key.revoke", "rate_limit.write", "session.login"} <= actions
    for row in rows:
        serialized = json.dumps(row["metadata"])
        assert key["token"] not in serialized
        assert password not in serialized
        assert "replacement-password" not in serialized


def test_audit_read_scopes_rows_and_paginates(stack) -> None:
    client, _runtime, _password = stack
    csrf = _ready(client, _password)
    org_id = client.get("/api/v1/me").json()["org_memberships"][0]["org_id"]
    mine, mine_project = _team_and_project(client, csrf, org_id, "Mine", "mine")
    other, other_project = _team_and_project(client, csrf, org_id, "Other", "other")
    mine_key = _key(client, csrf, mine_project["id"])
    other_key = _key(client, csrf, other_project["id"])
    _invite(client, csrf, org_id, "lead@example.com", team_id=mine["id"], team_role="team_admin")
    _invite(client, csrf, org_id, "dev@example.com", team_id=mine["id"], team_role="developer")
    _invite(client, csrf, org_id, "bill@example.com", org_role="billing")
    lead, _ = _member(client, "lead@example.com")
    developer, _ = _member(client, "dev@example.com")
    billing, _ = _member(client, "bill@example.com")

    path = f"/api/v1/orgs/{org_id}/audit"
    everything = client.get(path, params={"limit": 500}).json()
    assert everything["next_before"] is None
    targets = {(event["target_type"], event["target_id"]) for event in everything["events"]}
    assert ("team", mine["id"]) in targets
    assert ("team", other["id"]) in targets
    assert ("virtual_key", other_key["id"]) in targets

    assert developer.get(path).status_code == 403
    assert billing.get(path).status_code == 403

    scoped = lead.get(path, params={"limit": 500}).json()
    scoped_targets = {(event["target_type"], event["target_id"]) for event in scoped["events"]}
    assert {event["target_type"] for event in scoped["events"]} <= {
        "team",
        "project",
        "virtual_key",
    }
    assert ("team", mine["id"]) in scoped_targets
    assert ("project", mine_project["id"]) in scoped_targets
    assert ("virtual_key", mine_key["id"]) in scoped_targets
    assert ("team", other["id"]) not in scoped_targets
    assert ("project", other_project["id"]) not in scoped_targets
    assert ("virtual_key", other_key["id"]) not in scoped_targets

    seen: list[str] = []
    before: str | None = None
    while True:
        params: dict = {"limit": 2}
        if before is not None:
            params["before"] = before
        page = client.get(path, params=params).json()
        assert len(page["events"]) <= 2
        seen.extend(event["id"] for event in page["events"])
        before = page["next_before"]
        if before is None:
            break
    assert len(seen) == len(set(seen))
    assert set(seen) == {event["id"] for event in everything["events"]}

    filtered = client.get(path, params={"action": "key.create", "limit": 500}).json()
    assert filtered["events"]
    assert {event["action"] for event in filtered["events"]} == {"key.create"}
    assert {event["target_id"] for event in filtered["events"]} >= {
        mine_key["id"],
        other_key["id"],
    }


def test_request_metadata_read_is_team_scoped_and_paginates(stack) -> None:
    client, runtime, _password = stack
    csrf = _ready(client, _password)
    org_id = client.get("/api/v1/me").json()["org_memberships"][0]["org_id"]
    mine, mine_project = _team_and_project(client, csrf, org_id, "Mine", "mine")
    other, other_project = _team_and_project(client, csrf, org_id, "Other", "other")
    mine_key = _key(client, csrf, mine_project["id"])
    other_key = _key(client, csrf, other_project["id"])
    _invite(client, csrf, org_id, "lead@example.com", team_id=mine["id"], team_role="team_admin")
    lead, _ = _member(client, "lead@example.com")

    now = datetime.now(timezone.utc)
    seeds = [
        (now - timedelta(seconds=index), uuid.uuid4(), mine, mine_project, mine_key)
        for index in range(2)
    ]
    seeds.append((now - timedelta(seconds=2), uuid.uuid4(), other, other_project, other_key))
    with runtime.engine.begin() as connection:
        ensure_partitions(connection, now.date())
        connection.execute(
            text(
                "insert into request_metadata (created_at, request_id, org_id, team_id, "
                "project_id, key_id, protocol, route, public_model, status, http_status, "
                "latency_ms, ttfb_ms, stream, error_code, body_object_key) values "
                "(:created_at, :request_id, :org, :team, :project, :key, 'openai', "
                "'/v1/chat/completions', 'fixture-model', 'ok', 200, 12, 5, false, null, null)"
            ),
            [
                {
                    "created_at": created_at,
                    "request_id": request_id,
                    "org": uuid.UUID(org_id),
                    "team": uuid.UUID(team["id"]),
                    "project": uuid.UUID(project["id"]),
                    "key": b64_decode(key["id"], 16),
                }
                for created_at, request_id, team, project, key in seeds
            ],
        )

    path = f"/api/v1/orgs/{org_id}/requests"
    everything = client.get(path, params={"limit": 500}).json()
    assert everything["next_before"] is None
    assert [item["request_id"] for item in everything["requests"]] == [
        str(seed[1]) for seed in seeds
    ]
    assert [item["key_id"] for item in everything["requests"]] == [
        seed[4]["id"] for seed in seeds
    ]
    assert all(item["body_object_key"] is None for item in everything["requests"])
    assert everything["requests"][0]["protocol"] == "openai"
    assert everything["requests"][0]["route"] == "/v1/chat/completions"
    assert everything["requests"][0]["status"] == "ok"
    assert everything["requests"][0]["http_status"] == 200
    assert everything["requests"][0]["latency_ms"] == 12
    assert everything["requests"][0]["ttfb_ms"] == 5
    assert everything["requests"][0]["stream"] is False
    assert everything["requests"][0]["error_code"] is None

    scoped = lead.get(path, params={"limit": 500}).json()
    assert [item["team_id"] for item in scoped["requests"]] == [mine["id"], mine["id"]]
    denied = lead.get(path, params={"project_id": other_project["id"]})
    assert denied.status_code == 403

    filtered = client.get(path, params={"project_id": other_project["id"]}).json()
    assert [item["request_id"] for item in filtered["requests"]] == [str(seeds[2][1])]

    first = client.get(path, params={"limit": 2}).json()
    assert len(first["requests"]) == 2
    assert first["next_before"] == first["requests"][-1]["created_at"]
    second = client.get(
        path, params={"limit": 2, "before": first["next_before"]}
    ).json()
    assert len(second["requests"]) == 1
    assert second["next_before"] is None
    assert {item["request_id"] for item in first["requests"]}.isdisjoint(
        item["request_id"] for item in second["requests"]
    )


def test_request_metadata_partitions_exist_for_four_days(stack) -> None:
    _client, runtime, _password = stack
    today = date.today()
    with runtime.engine.connect() as connection:
        for offset in range(4):
            day = today + timedelta(days=offset)
            name = f"request_metadata_{day.strftime('%Y_%m_%d')}"
            found = connection.execute(
                text("select to_regclass(:name)"), {"name": name}
            ).scalar()
            assert found is not None, name


def test_retention_opt_in_is_owner_only(stack) -> None:
    client, runtime, _password = stack
    csrf = _ready(client, _password)
    org_id = client.get("/api/v1/me").json()["org_memberships"][0]["org_id"]
    _invite(client, csrf, org_id, "bill@example.com", org_role="billing")
    billing, billing_csrf = _member(client, "bill@example.com")

    patched = _call(
        client,
        csrf,
        "PATCH",
        f"/api/v1/orgs/{org_id}",
        json={"request_body_retention": "redacted"},
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["request_body_retention"] == "redacted"
    with runtime.engine.begin() as connection:
        stored = connection.execute(
            text("select request_body_retention from organizations where id = :org"),
            {"org": uuid.UUID(org_id)},
        ).scalar()
        actions = {
            row[0]
            for row in connection.execute(text("select action from audit_events"))
        }
    assert stored == "redacted"
    assert "org.update" in actions

    renamed = _call(client, csrf, "PATCH", f"/api/v1/orgs/{org_id}", json={"name": "Renamed"})
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["name"] == "Renamed"
    assert renamed.json()["request_body_retention"] == "redacted"

    unknown = _call(
        client,
        csrf,
        "PATCH",
        f"/api/v1/orgs/{org_id}",
        json={"request_body_retention": "everything"},
    )
    assert unknown.status_code == 422

    denied = _call(
        billing,
        billing_csrf,
        "PATCH",
        f"/api/v1/orgs/{org_id}",
        json={"request_body_retention": "off"},
    )
    assert denied.status_code == 403
