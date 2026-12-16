"""Phase 8: the console bundle is served at `/` and the API still needs a session."""

from pathlib import Path

from fastapi.testclient import TestClient

from ih_control.main import create_app


def _bundle(tmp_path: Path) -> Path:
    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text("<!doctype html><title>Console</title>", encoding="utf-8")
    (dist / "assets" / "app.js").write_text("export const app = 1;\n", encoding="utf-8")
    return dist


def _client(monkeypatch, dist: Path | None) -> TestClient:
    if dist is not None:
        monkeypatch.setenv("IH_CONSOLE_DIST", str(dist))
    else:
        monkeypatch.delenv("IH_CONSOLE_DIST", raising=False)
    return TestClient(create_app())


def test_index_is_the_built_bundle(monkeypatch, tmp_path) -> None:
    client = _client(monkeypatch, _bundle(tmp_path))
    response = client.get("/")
    assert response.status_code == 200
    assert "Console" in response.text
    assert response.headers["content-type"].startswith("text/html")


def test_client_routes_fall_back_to_the_bundle(monkeypatch, tmp_path) -> None:
    client = _client(monkeypatch, _bundle(tmp_path))
    response = client.get("/teams")
    assert response.status_code == 200
    assert "Console" in response.text


def test_assets_are_served_from_the_bundle(monkeypatch, tmp_path) -> None:
    client = _client(monkeypatch, _bundle(tmp_path))
    response = client.get("/assets/app.js")
    assert response.status_code == 200
    assert response.text == "export const app = 1;\n"


def test_traversal_outside_the_bundle_is_not_served(monkeypatch, tmp_path) -> None:
    dist = _bundle(tmp_path)
    (tmp_path / "secret.txt").write_text("do not serve", encoding="utf-8")
    client = _client(monkeypatch, dist)
    response = client.get("/../secret.txt")
    assert "do not serve" not in response.text


def test_unknown_api_path_is_not_the_bundle(monkeypatch, tmp_path) -> None:
    client = _client(monkeypatch, _bundle(tmp_path))
    response = client.get("/api/v1/nope")
    assert response.status_code == 404
    assert response.json() == {"detail": "not_found"}


def test_internal_snapshot_is_absent_on_the_public_port(monkeypatch, tmp_path) -> None:
    client = _client(monkeypatch, _bundle(tmp_path))
    assert client.get("/internal/snapshot").status_code == 404


def test_console_carries_csp_and_no_cors_header(monkeypatch, tmp_path) -> None:
    client = _client(monkeypatch, _bundle(tmp_path))
    response = client.get("/")
    assert "default-src 'self'" in response.headers["content-security-policy"]
    assert "access-control-allow-origin" not in response.headers


def test_placeholder_when_no_bundle_is_built(monkeypatch) -> None:
    client = _client(monkeypatch, None)
    response = client.get("/")
    assert response.status_code == 200
    assert "Control plane" in response.text


def test_api_rejects_a_request_without_a_cookie(stack) -> None:
    client, _runtime, _password = stack
    response = client.get("/api/v1/orgs")
    assert response.status_code == 401
    assert response.json() == {"detail": "unauthorized"}
