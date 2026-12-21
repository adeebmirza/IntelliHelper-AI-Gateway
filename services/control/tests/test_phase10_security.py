"""Phase 10 security bar: compose ports, the public port, and the internal token.

Items 6, 7, and 10 are deployment facts, so they are asserted against
`deploy/compose.yaml` and the public app. Item 2 covers `IH_INTERNAL_TOKEN`.
"""

import inspect
from pathlib import Path

import yaml
from fastapi.testclient import TestClient

from ih_control.main import _token_matches, create_app

ROOT = Path(__file__).resolve().parents[3]
COMPOSE = ROOT / "deploy" / "compose.yaml"


def _compose() -> dict:
    return yaml.safe_load(COMPOSE.read_text(encoding="utf-8"))


def _published(container_port: int) -> list[tuple[str, str]]:
    """Every (service, mapping) that publishes `container_port` on the host."""
    found: list[tuple[str, str]] = []
    for name, service in (_compose().get("services") or {}).items():
        for mapping in service.get("ports") or []:
            if isinstance(mapping, str):
                text = mapping
            else:
                text = f"{mapping.get('published')}:{mapping.get('target')}"
            parts = text.split(":")
            if len(parts) >= 2 and parts[-1].split("/")[0] == str(container_port):
                found.append((name, text))
    return found


def test_compose_publishes_no_host_port_for_the_control_internal_port() -> None:
    assert _published(8001) == [], "port 8001 must stay inside the compose network"


def test_compose_does_not_publish_the_gateway_admin_port() -> None:
    assert _published(8081) == [], "the gateway admin port must stay on 127.0.0.1:8081"
    gateway = _compose()["services"]["ih-gateway"]
    environment = gateway.get("environment") or {}
    admin_bind = environment.get("IH_ADMIN_BIND")
    if admin_bind is not None:
        assert admin_bind.startswith(("127.0.0.1:", "[::1]:", "localhost:")), admin_bind
    # The process default is 127.0.0.1:8081 and nothing overrides it.
    assert "IH_ADMIN_BIND" not in environment or admin_bind is not None


def test_the_gateway_pulls_from_a_non_loopback_control_plane() -> None:
    environment = _compose()["services"]["ih-gateway"]["environment"]
    url = environment["IH_CONTROL_SNAPSHOT_URL"]
    assert url.endswith(":8001/internal/snapshot"), url
    assert "127.0.0.1" not in url and "localhost" not in url, url


def test_the_public_port_has_no_internal_snapshot_route(monkeypatch) -> None:
    monkeypatch.delenv("IH_CONSOLE_DIST", raising=False)
    client = TestClient(create_app())
    for method in ("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"):
        response = client.request(method, "/internal/snapshot")
        assert response.status_code == 404, method
    paths = {getattr(route, "path", None) for route in client.app.routes}
    assert "/internal/snapshot" not in paths


def test_the_internal_token_compare_is_constant_time() -> None:
    source = inspect.getsource(_token_matches)
    assert "hmac.compare_digest" in source, source
    names = _token_matches.__code__.co_names
    assert "compare_digest" in names
    assert "sha256" in names, "both sides must be digests"
    assert "==" not in source.split("return", 1)[1], source

    expected = "i" * 32
    assert _token_matches(expected, expected)
    assert not _token_matches("i" * 31 + "j", expected)
    assert not _token_matches(expected[:-1] + "j", expected)
    assert not _token_matches("", expected)
    assert not _token_matches(expected, "")
    assert not _token_matches("short", expected)
