import httpx
import pytest

from ih_control.main import app


@pytest.mark.anyio
async def test_health_routes() -> None:
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        for path in ("/healthz", "/api/v1/healthz"):
            response = await client.get(path)
            assert response.status_code == 200
            assert response.json() == {"status": "ok"}
        missing = await client.get("/internal/snapshot")
        assert missing.status_code == 404


def test_openapi_omits_internal_snapshot() -> None:
    paths = set(app.openapi()["paths"])
    assert paths == {"/healthz", "/api/v1/healthz"}
    assert "/internal/snapshot" not in paths
