"""Phase 10 item 4: no plaintext provider secret in the Redis snapshot bytes.

The decrypted snapshot JSON is allowed to carry the secret. The sealed blob in
Redis, the last-known-good file, every other Redis key, and the private
`/internal/snapshot` response are not.
"""

from fastapi.testclient import TestClient

from ih_control.main import create_private_app
from ih_control.snapshot.leader import read_current
from ih_control.snapshot.publish import KEY_CURRENT, KEY_REVISION
from tests.test_phase5_snapshot import _call, _compiler, _owner

SECRET = "sk-phase10-provider-secret-canary-0123456789"


def _bytes(value) -> bytes:
    if value is None:
        return b""
    if isinstance(value, str):
        return value.encode("utf-8")
    return bytes(value)


def test_no_plaintext_provider_secret_reaches_redis_or_the_private_endpoint(
    stack, tmp_path
) -> None:
    client, runtime, _password = stack
    csrf = _owner(client, _password)
    org_id = client.get("/api/v1/me").json()["org_memberships"][0]["org_id"]
    credential = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/orgs/{org_id}/credentials",
        json={
            "name": "openai",
            "provider": "openai",
            "base_url": "https://example.com/v1",
            "secret": SECRET,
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
            "provider_model": "gpt-4.1-mini",
            "capability": "text.chat",
        },
    )
    assert deployment.status_code == 201, deployment.text

    path = tmp_path / "snapshot.bin"
    compiler = _compiler(runtime, snapshot_path=path)
    assert compiler.run_once() == "published"

    raw = read_current(runtime.redis)
    assert raw is not None
    assert SECRET.encode() not in raw, "the Redis blob carries the plaintext secret"
    assert SECRET.encode() not in path.read_bytes(), "the last-known-good file leaks it"
    assert SECRET.encode() not in _bytes(runtime.redis.get(KEY_REVISION))
    for key in runtime.redis.keys("*"):
        assert SECRET.encode() not in _bytes(runtime.redis.get(key)), key
    assert _bytes(runtime.redis.get(KEY_CURRENT)) == raw

    _major, _minor, _revision, plain = runtime.keys.open_snapshot(raw)
    assert SECRET in plain.decode("utf-8"), "the decrypted JSON is allowed to carry it"

    private = TestClient(create_private_app(runtime))
    pulled = private.get(
        "/internal/snapshot",
        headers={"Authorization": "Bearer " + runtime.settings.internal_token},
    )
    assert pulled.status_code == 200, pulled.text
    assert SECRET.encode() not in pulled.content
