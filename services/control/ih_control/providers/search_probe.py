"""Send one short query to a saved search engine and report whether it answered."""

from __future__ import annotations

import base64
import json
from dataclasses import dataclass
from urllib.parse import quote, urlsplit

import httpx

from ih_control.ssrf import SsrfError, normalize_base_url

_QUERY = "test"
_MAX = 1


@dataclass(frozen=True)
class SearchProbe:
    ok: bool
    http_status: int
    message: str
    reply: str | None = None


def probe_search(
    *,
    base_url: str,
    secret: str,
    engine: str,
    options: dict[str, str],
    allow_insecure: bool,
    resolve,
) -> SearchProbe:
    try:
        pinned = normalize_base_url(base_url, allow_insecure=allow_insecure, resolve=resolve)
    except SsrfError as err:
        return SearchProbe(False, 0, err.code)
    try:
        call = build_call(engine, urlsplit(pinned.base_url).path, secret.strip(), options)
    except ProbeInput as err:
        return SearchProbe(False, 0, err.message)
    parts = urlsplit(pinned.base_url)
    url = f"{parts.scheme}://{parts.netloc}{call.path}"
    try:
        with httpx.Client(timeout=25.0, follow_redirects=False) as client:
            response = client.request(call.method, url, headers=call.headers, content=call.body)
    except httpx.TimeoutException:
        return SearchProbe(False, 0, "The search engine did not respond.")
    except httpx.HTTPError:
        return SearchProbe(False, 0, "The search engine could not be reached.")
    text = response.text
    for hidden in (secret, secret.strip()):
        if hidden:
            text = text.replace(hidden, "[redacted]")
    if not 200 <= response.status_code < 300:
        detail = _short(text)
        message = f"The search engine answered with HTTP {response.status_code}."
        if detail:
            message = f"{message} {detail}"
        return SearchProbe(False, response.status_code, message)
    titles = _titles(text)
    if titles:
        shown = "; ".join(titles[:3])
        return SearchProbe(True, response.status_code, "Working.", shown)
    return SearchProbe(True, response.status_code, "Working. The engine answered.")


class ProbeInput(Exception):
    def __init__(self, message: str) -> None:
        self.message = message
        super().__init__(message)


@dataclass(frozen=True)
class _Call:
    method: str
    path: str
    headers: dict[str, str]
    body: bytes | None


def build_call(engine: str, base_path: str, key: str, options: dict[str, str]) -> _Call:
    query_body = {"query": _QUERY, "max_results": _MAX}
    if engine == "perplexity":
        return _post(join_route(base_path, ("/search",)), _bearer(key), query_body)
    if engine == "tavily":
        return _post(join_route(base_path, ("/search",)), _bearer(key), query_body)
    if engine == "exa_ai":
        return _post(
            join_route(base_path, ("/search",)),
            _header("x-api-key", key),
            {"query": _QUERY, "numResults": _MAX},
        )
    if engine == "parallel_ai":
        advanced = {"max_results": _MAX}
        return _post(
            join_route(base_path, ("/v1/search",)),
            _header("x-api-key", key),
            {
                "search_queries": [_QUERY],
                "objective": _QUERY,
                "mode": "basic",
                "advanced_settings": advanced,
            },
        )
    if engine in {"firecrawl", "fastcrw"}:
        body: dict = {"query": _QUERY, "limit": _MAX}
        return _post(join_route(base_path, ("/search",)), _bearer(key), body)
    if engine == "linkup":
        return _post(
            join_route(base_path, ("/search",)),
            _bearer(key),
            {"query": _QUERY, "maxResults": _MAX},
        )
    if engine == "serper":
        return _post(
            join_route(base_path, ("/search",)),
            _header("X-API-KEY", key),
            {"q": _QUERY, "num": _MAX},
        )
    if engine == "seltz":
        return _post(
            join_route(base_path, ("/v1/search", "/search")),
            _bearer(key),
            {"query": _QUERY, "max_results": _MAX, "max_tokens_per_page": 1024},
        )
    if engine == "nimble":
        return _post(
            join_route(base_path, ("/v2/search", "/search")),
            _bearer(key),
            {"query": _QUERY, "max_results": _MAX},
        )
    if engine == "you_com":
        if base_path.endswith("/v1/agents/search") or base_path.endswith("/v1/search"):
            path = base_path
        elif key == "":
            raise ProbeInput("This search tool needs an API key, or the keyless You.com URL.")
        else:
            path = join_route(base_path, ("/v1/search",))
        headers = {"content-type": "application/json"}
        if key:
            headers["x-api-key"] = key
        return _Call("POST", path, headers, _dump({"query": _QUERY, "count": _MAX}))
    if engine == "deepseek":
        return _post(
            join_route(base_path, ("/v1/tools/search",)),
            _bearer(key),
            {"query": _QUERY, "count": _MAX},
        )
    if engine == "webiq":
        return _post(
            join_route(base_path, ("/search/web",)),
            _header("x-apikey", key),
            {
                "contentFormat": "passage",
                "maxLength": 5000,
                "query": _QUERY,
                "maxResults": _MAX,
            },
        )
    if engine == "brave":
        return _get(
            base_path,
            ("/res/v1/web/search",),
            _header("X-Subscription-Token", key),
            {"q": _QUERY, "count": "1"},
        )
    if engine == "duckduckgo":
        return _get(
            base_path,
            (),
            {},
            {"q": _QUERY, "format": "json", "no_html": "1", "skip_disambig": "1"},
        )
    if engine == "searxng":
        headers = {"authorization": f"Bearer {key}"} if key else {}
        return _get(base_path, ("/search",), headers, {"q": _QUERY, "format": "json"})
    if engine == "google_pse":
        cx = options.get("cx", "").strip()
        if cx == "":
            raise ProbeInput("This search tool needs a search engine id (cx).")
        return _get(
            base_path,
            ("/customsearch/v1",),
            {},
            {"key": _require(key), "cx": cx, "q": _QUERY, "num": "1"},
        )
    if engine == "searchapi":
        return _get(
            base_path,
            ("/api/v1/search",),
            {},
            {"engine": "google", "api_key": _require(key), "q": _QUERY, "num": "1"},
        )
    if engine == "apiserpent":
        return _get(
            base_path,
            ("/api/search/quick",),
            _header("X-API-Key", key),
            {"q": _QUERY, "num": "1"},
        )
    if engine == "tinyfish":
        return _get(base_path, (), _header("X-API-Key", key), {"query": _QUERY})
    if engine == "dataforseo":
        login, separator, password = key.partition(":")
        if separator != ":" or login == "" or password == "":
            raise ProbeInput("DataForSEO needs a login:password secret.")
        token = base64.b64encode(f"{login}:{password}".encode()).decode("ascii")
        return _Call(
            "POST",
            join_route(base_path, ("/v3/serp/google/organic/live/advanced",)),
            {"authorization": f"Basic {token}", "content-type": "application/json"},
            _dump([{"keyword": _QUERY, "depth": _MAX}]),
        )
    if engine == "xai":
        model = options.get("model", "").strip() or "grok-4"
        return _post(
            join_route(base_path, ("/responses",)),
            _bearer(key),
            {
                "model": model,
                "input": _QUERY,
                "tools": [{"type": "x_search"}],
                "tool_choice": "required",
                "store": False,
            },
        )
    if engine == "bing_grounding":
        model = options.get("model", "").strip()
        if model == "":
            raise ProbeInput("This search tool needs a Foundry model deployment.")
        return _post(
            join_route(base_path, ("/openai/v1/responses",)),
            _bearer(key),
            {"model": model, "input": _QUERY, "tools": [{"type": "web_search"}]},
        )
    if engine == "agentcore":
        tool = options.get("tool_name", "").strip() or "web-search-tool___WebSearch"
        if not tool.endswith("___WebSearch"):
            raise ProbeInput("The AgentCore tool name must end with ___WebSearch.")
        headers = _bearer(key)
        headers["accept"] = "application/json, text/event-stream"
        headers["mcp-protocol-version"] = "2025-03-26"
        return _Call(
            "POST",
            base_path or "/",
            headers,
            _dump(
                {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": {"name": tool, "arguments": {"query": _QUERY, "maxResults": _MAX}},
                }
            ),
        )
    raise ProbeInput("That search engine is not supported.")


def join_route(base_path: str, suffixes: tuple[str, ...]) -> str:
    base = base_path.rstrip("/")
    for suffix in suffixes:
        suffix = suffix.lstrip("/")
        if suffix and (base.endswith(f"/{suffix}") or base == suffix):
            return base or "/"
    suffix = suffixes[0].lstrip("/") if suffixes else ""
    if suffix == "":
        return base_path or "/"
    if base == "":
        return f"/{suffix}"
    return f"{base}/{suffix}"


def _post(path: str, headers: dict[str, str], body: dict) -> _Call:
    headers = {**headers, "content-type": "application/json"}
    return _Call("POST", path, headers, _dump(body))


def _get(
    base_path: str,
    suffixes: tuple[str, ...],
    headers: dict[str, str],
    params: dict[str, str],
) -> _Call:
    path = base_path or "/" if not suffixes else join_route(base_path, suffixes)
    encoded = (f"{quote(key, safe='')}={quote(value, safe='')}" for key, value in params.items())
    query = "&".join(encoded)
    if query:
        path = f"{path}?{query}"
    return _Call("GET", path, headers, None)


def _bearer(key: str) -> dict[str, str]:
    return {"authorization": f"Bearer {_require(key)}"}


def _header(name: str, key: str) -> dict[str, str]:
    return {name: _require(key)}


def _require(key: str) -> str:
    if key == "" or any(ord(ch) < 32 or ord(ch) == 127 for ch in key):
        raise ProbeInput("This search tool needs an API key.")
    return key


def _dump(body: object) -> bytes:
    return json.dumps(body, separators=(",", ":")).encode()


def _short(text: str) -> str:
    compact = " ".join(text.split())
    if len(compact) > 180:
        return compact[:180] + "…"
    return compact


def _titles(text: str) -> list[str]:
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        return []
    found: list[str] = []
    _walk(parsed, found)
    return found


def _walk(value: object, found: list[str]) -> None:
    if isinstance(value, list):
        for item in value:
            _walk(item, found)
        return
    if not isinstance(value, dict):
        return
    url = _first(value, ("url", "link", "FirstURL", "href", "AbstractURL"))
    if isinstance(url, str) and url.startswith(("http://", "https://")):
        title = _first(value, ("title", "name", "Heading")) or url
        if isinstance(title, str) and title not in found:
            found.append(title)
        return
    keys = (
        "results",
        "organic",
        "items",
        "web",
        "data",
        "RelatedTopics",
        "organic_results",
        "result",
        "tasks",
    )
    for key in keys:
        child = value.get(key)
        if child is not None:
            _walk(child, found)


def _first(value: dict, keys: tuple[str, ...]) -> str | None:
    for key in keys:
        item = value.get(key)
        if isinstance(item, str) and item:
            return item
    return None
