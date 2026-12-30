"""A base64 id in a path routes whatever its standard base64 looks like.

Standard base64 of 16 bytes holds `/` and `+` about 29% of the time. Starlette
percent-decodes the path before routing, so such an id has no route to hit
unless the caller sends the URL-safe form.
"""

import base64
from urllib.parse import quote

import pytest
from sqlalchemy import text

from ih_control.tokens import b64_encode, sha256
from tests.test_phase5_rbac import _call, _path_id, _ready

# 0xFB 0xFF 0xBF encodes to `+/+/`, so this id holds both a `/` and a `+`.
AWKWARD = bytes([0xFB, 0xFF, 0xBF]) + bytes(13)
# 0xF8 encodes to `+AAA`: a `+` but no `/`, so the standard form can still route.
PLUS_ONLY = bytes([0xF8]) + bytes(15)


def _setup(client, password):
    csrf = _ready(client, password)
    me = client.get("/api/v1/me").json()
    org_id = me["org_memberships"][0]["org_id"]
    team_id = client.get(f"/api/v1/orgs/{org_id}/teams").json()[0]["id"]
    project = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/teams/{team_id}/projects",
        json={"name": "App", "slug": "app", "environment": "development"},
    ).json()
    return csrf, me, org_id, team_id, project


def _insert_virtual_key(runtime, key_id, me, org_id, team_id, project_id) -> None:
    with runtime.engine.begin() as conn:
        conn.execute(
            text(
                "insert into virtual_keys (id, org_id, team_id, project_id, name, key_prefix, "
                "secret_hash, created_by, created_at) values (:id, :org, :team, :project, 'k', "
                "'ihk_test_', :secret, :created_by, now())"
            ),
            {
                "id": key_id,
                "org": org_id,
                "team": team_id,
                "project": project_id,
                "secret": sha256(key_id),
                "created_by": me["id"],
            },
        )
        conn.execute(
            text(
                "insert into virtual_key_projects (key_id, project_id, position) "
                "values (:id, :project, 0)"
            ),
            {"id": key_id, "project": project_id},
        )


def _insert_admin_key(runtime, key_id, me, org_id) -> None:
    with runtime.engine.begin() as conn:
        conn.execute(
            text(
                "insert into admin_keys (id, org_id, name, secret_hash, created_by, created_at) "
                "values (:id, :org, 'ci', :secret, :created_by, now())"
            ),
            {"id": key_id, "org": org_id, "secret": sha256(key_id), "created_by": me["id"]},
        )


def test_key_id_with_slash_and_plus_revokes_through_the_path(stack) -> None:
    client, runtime, password = stack
    csrf, me, org_id, team_id, project = _setup(client, password)
    standard = b64_encode(AWKWARD)
    assert "/" in standard and "+" in standard
    _insert_virtual_key(runtime, AWKWARD, me, org_id, team_id, project["id"])

    # The standard form is what the payload carries, and it cannot be routed.
    unroutable = _call(client, csrf, "POST", f"/api/v1/keys/{quote(standard, safe='')}/revoke")
    assert unroutable.status_code == 404

    revoked = _call(client, csrf, "POST", f"/api/v1/keys/{_path_id(standard)}/revoke")
    assert revoked.status_code == 200, revoked.text
    assert revoked.json()["id"] == standard
    assert revoked.json()["revoked_at"] is not None


def test_admin_key_id_with_slash_and_plus_revokes_through_the_path(stack) -> None:
    client, runtime, password = stack
    csrf, me, org_id, _team_id, _project = _setup(client, password)
    standard = b64_encode(AWKWARD)
    _insert_admin_key(runtime, AWKWARD, me, org_id)

    revoked = _call(client, csrf, "POST", f"/api/v1/admin-keys/{_path_id(standard)}/revoke")
    assert revoked.status_code == 200, revoked.text
    assert revoked.json()["id"] == standard
    assert revoked.json()["revoked_at"] is not None


@pytest.mark.parametrize(
    "encode",
    [
        lambda raw: base64.b64encode(raw).decode("ascii"),
        lambda raw: base64.b64encode(raw).decode("ascii").rstrip("="),
        lambda raw: base64.urlsafe_b64encode(raw).decode("ascii"),
        lambda raw: base64.urlsafe_b64encode(raw).decode("ascii").rstrip("="),
    ],
    ids=["standard", "standard-unpadded", "urlsafe", "urlsafe-unpadded"],
)
def test_both_alphabets_with_and_without_padding_are_accepted(stack, encode) -> None:
    client, runtime, password = stack
    csrf, me, org_id, team_id, project = _setup(client, password)
    standard = b64_encode(PLUS_ONLY)
    _insert_virtual_key(runtime, PLUS_ONLY, me, org_id, team_id, project["id"])

    revoked = _call(client, csrf, "POST", f"/api/v1/keys/{encode(PLUS_ONLY)}/revoke")
    assert revoked.status_code == 200, revoked.text
    assert revoked.json()["id"] == standard


@pytest.mark.parametrize("size", [15, 17, 32])
def test_an_id_that_is_not_16_bytes_is_rejected(stack, size) -> None:
    client, runtime, password = stack
    csrf, _me, _org_id, _team_id, _project = _setup(client, password)
    value = base64.urlsafe_b64encode(bytes(size)).decode("ascii").rstrip("=")

    revoked = _call(client, csrf, "POST", f"/api/v1/keys/{value}/revoke")
    assert revoked.status_code == 403, revoked.text
    admin = _call(client, csrf, "POST", f"/api/v1/admin-keys/{value}/revoke")
    assert admin.status_code == 403, admin.text


@pytest.mark.parametrize("value", ["not-base64", "AAAA", "a-b_c+d", "AA==AAAA"])
def test_an_id_that_is_not_base64_is_rejected(stack, value) -> None:
    client, _runtime, password = stack
    csrf, _me, _org_id, _team_id, _project = _setup(client, password)

    revoked = _call(client, csrf, "POST", f"/api/v1/keys/{value}/revoke")
    assert revoked.status_code == 403, revoked.text
