"""A catalog row may name a reserved capability. The gateway answers such a
path with 501 before any adapter, so the row compiles and stays inert."""

import json

from jsonschema import Draft7Validator

from ih_control.snapshot.leader import read_current
from tests.test_phase5_snapshot import _call, _compiler, _owner


def _setup(client, csrf, org_id, team_id, capability: str, model: str):
    project = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/teams/{team_id}/projects",
        json={"name": "App", "slug": "app", "environment": "development"},
    ).json()
    credential = _call(
        client,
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
        client,
        csrf,
        "POST",
        f"/api/v1/orgs/{org_id}/deployments",
        json={
            "credential_id": credential.json()["id"],
            "provider_model": model,
            "capability": capability,
        },
    )
    assert deployment.status_code == 201, deployment.text
    return project, deployment.json()["id"]


def _route(client, csrf, project_id: str, model: str, capability: str, deployment_id: str):
    return _call(
        client,
        csrf,
        "PUT",
        f"/api/v1/projects/{project_id}/routes/{model}",
        json={
            "capability": capability,
            "strategy": "priority",
            "max_attempts": 1,
            "per_try_timeout_ms": 1000,
            "total_timeout_ms": 1000,
            "targets": [{"position": 0, "deployment_id": deployment_id, "weight": 1}],
        },
    )


def test_a_reserved_capability_row_compiles(stack) -> None:
    client, runtime, password = stack
    csrf = _owner(client, password)
    org_id = client.get("/api/v1/me").json()["org_memberships"][0]["org_id"]
    team_id = client.get(f"/api/v1/orgs/{org_id}/teams").json()[0]["id"]
    project, deployment_id = _setup(client, csrf, org_id, team_id, "vision.ocr", "ocr-model")

    created = _route(client, csrf, project["id"], "ocr", "vision.ocr", deployment_id)
    assert created.status_code == 200, created.text

    compiler = _compiler(runtime)
    assert compiler.run_once() == "published"
    _major, _minor, _revision, plain = runtime.keys.open_snapshot(read_current(runtime.redis))
    document = json.loads(plain)
    assert [row["capability"] for row in document["routes"]] == ["vision.ocr"]
    schema = json.loads(runtime.settings.snapshot_schema.read_text(encoding="utf-8"))
    Draft7Validator(schema, format_checker=Draft7Validator.FORMAT_CHECKER).validate(document)


def test_a_capability_with_no_adapter_and_no_reserved_path_is_refused(stack) -> None:
    client, _runtime, password = stack
    csrf = _owner(client, password)
    org_id = client.get("/api/v1/me").json()["org_memberships"][0]["org_id"]
    team_id = client.get(f"/api/v1/orgs/{org_id}/teams").json()[0]["id"]
    project, deployment_id = _setup(client, csrf, org_id, team_id, "text.completions", "legacy")

    refused = _route(client, csrf, project["id"], "legacy", "text.completions", deployment_id)
    assert refused.status_code == 400, refused.text
    assert refused.json()["detail"] == "capability"
