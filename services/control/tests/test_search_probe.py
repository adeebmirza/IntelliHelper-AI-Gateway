"""A saved search tool can be asked one query without keeping the secret."""

import json

import httpx
import pytest

from ih_control.providers.search_probe import build_call, join_route, probe_search


def test_a_custom_base_keeps_its_path() -> None:
    assert join_route("/selfhosted", ("/search",)) == "/selfhosted/search"
    assert join_route("/selfhosted/search", ("/search",)) == "/selfhosted/search"


def test_searxng_asks_for_json_on_the_operator_host() -> None:
    call = build_call("searxng", "/searx", "", {})
    assert call.method == "GET"
    assert call.path.startswith("/searx/search?")
    assert "format=json" in call.path
    assert "authorization" not in call.headers


def test_a_missing_key_is_reported_before_any_request() -> None:
    result = probe_search(
        base_url="https://api.tavily.com",
        secret="",
        engine="tavily",
        options={},
        allow_insecure=False,
        resolve=lambda host, port: ["93.184.216.34"],
    )
    assert result.ok is False
    assert "API key" in result.message


def test_a_successful_answer_is_working(monkeypatch: pytest.MonkeyPatch) -> None:
    class FakeResponse:
        status_code = 200
        text = json.dumps({"results": [{"title": "Rust", "url": "https://www.rust-lang.org"}]})

    class FakeClient:
        def __init__(self, **_kwargs: object) -> None:
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args: object) -> None:
            return None

        def request(self, method, url, headers, content):
            assert method == "POST"
            assert url == "https://api.tavily.com/search"
            assert headers["authorization"] == "Bearer secret-key"
            assert json.loads(content or b"")["query"] == "test"
            return FakeResponse()

    monkeypatch.setattr(httpx, "Client", FakeClient)
    result = probe_search(
        base_url="https://api.tavily.com",
        secret="secret-key",
        engine="tavily",
        options={},
        allow_insecure=False,
        resolve=lambda host, port: ["93.184.216.34"],
    )
    assert result.ok is True
    assert result.message == "Working."
    assert result.reply == "Rust"


def test_an_upstream_error_is_not_working(monkeypatch: pytest.MonkeyPatch) -> None:
    class FakeResponse:
        status_code = 401
        text = "unauthorized"

    class FakeClient:
        def __init__(self, **_kwargs: object) -> None:
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args: object) -> None:
            return None

        def request(self, *_args: object, **_kwargs: object) -> FakeResponse:
            return FakeResponse()

    monkeypatch.setattr(httpx, "Client", FakeClient)
    result = probe_search(
        base_url="https://api.tavily.com",
        secret="secret-key",
        engine="tavily",
        options={},
        allow_insecure=False,
        resolve=lambda host, port: ["93.184.216.34"],
    )
    assert result.ok is False
    assert "401" in result.message
