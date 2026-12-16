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
        assert "access-control-allow-origin" not in {key.lower() for key in response.headers}
        assert "default-src 'self'" in response.headers["content-security-policy"]


def test_openapi_omits_internal_snapshot() -> None:
    paths = set(app.openapi()["paths"])
    assert "/healthz" in paths
    assert "/api/v1/healthz" in paths
    assert "/internal/snapshot" not in paths
