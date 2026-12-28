"""Web search engines the gateway can call.

The list follows LiteLLM's search providers. Every engine accepts an operator
base URL. When that URL is set it replaces the vendor default, including for
engines LiteLLM's own proxy UI will not retarget. SearXNG, DuckDuckGo, and
Bedrock AgentCore have no vendor host until the operator supplies one.
"""

from __future__ import annotations

from dataclasses import dataclass

from ih_control.providers.errors import ProviderInputError


@dataclass(frozen=True)
class SearchField:
    name: str
    label: str
    required: bool


@dataclass(frozen=True)
class SearchEngine:
    id: str
    label: str
    default_base: str | None
    key_required: bool
    base_required: bool
    fields: tuple[SearchField, ...] = ()
    # The stored secret is ``login:password`` rather than one API key.
    basic_auth: bool = False
    https_only: bool = False


ENGINES: tuple[SearchEngine, ...] = (
    SearchEngine("perplexity", "Perplexity", "https://api.perplexity.ai", True, False),
    SearchEngine("tavily", "Tavily", "https://api.tavily.com", True, False),
    SearchEngine("parallel_ai", "Parallel AI", "https://api.parallel.ai", True, False),
    SearchEngine("exa_ai", "Exa", "https://api.exa.ai", True, False),
    SearchEngine(
        "brave",
        "Brave Search",
        "https://api.search.brave.com/res/v1/web/search",
        True,
        False,
    ),
    SearchEngine(
        "google_pse",
        "Google Programmable Search",
        "https://www.googleapis.com/customsearch/v1",
        True,
        False,
        (SearchField("cx", "Search engine id (cx)", True),),
    ),
    SearchEngine(
        "dataforseo",
        "DataForSEO",
        "https://api.dataforseo.com/v3/serp/google/organic/live/advanced",
        True,
        False,
        basic_auth=True,
    ),
    SearchEngine("firecrawl", "Firecrawl", "https://api.firecrawl.dev/v2", True, False),
    SearchEngine("fastcrw", "fastCRW", "https://fastcrw.com/api/v1", True, False),
    SearchEngine("searxng", "SearXNG", None, False, True),
    SearchEngine("linkup", "Linkup", "https://api.linkup.so/v1", True, False),
    SearchEngine("duckduckgo", "DuckDuckGo", "https://api.duckduckgo.com", False, False),
    SearchEngine(
        "searchapi",
        "SearchAPI.io",
        "https://www.searchapi.io/api/v1/search",
        True,
        False,
    ),
    SearchEngine("serper", "Serper", "https://google.serper.dev", True, False),
    SearchEngine("seltz", "Seltz", "https://api.seltz.ai", True, False),
    SearchEngine("you_com", "You.com", "https://ydc-index.io", False, False),
    SearchEngine("apiserpent", "APISerpent", "https://apiserpent.com", True, False),
    SearchEngine("tinyfish", "TinyFish", "https://api.search.tinyfish.ai", True, False),
    SearchEngine("nimble", "Nimble", "https://sdk.nimbleway.com/v2", True, False),
    SearchEngine(
        "webiq",
        "Microsoft Web IQ",
        "https://api.microsoft.ai/v3",
        True,
        False,
        https_only=True,
    ),
    SearchEngine("deepseek", "DeepSeek", "https://api.deepseek.com", True, False),
    SearchEngine(
        "xai",
        "xAI",
        "https://api.x.ai/v1",
        True,
        False,
        (SearchField("model", "Search model", False),),
    ),
    SearchEngine(
        "agentcore",
        "Bedrock AgentCore",
        None,
        True,
        True,
        (SearchField("tool_name", "MCP tool name", False),),
    ),
    SearchEngine(
        "bing_grounding",
        "Grounding with Bing",
        None,
        True,
        True,
        (SearchField("model", "Foundry model deployment", True),),
        https_only=True,
    ),
)

BY_ID = {engine.id: engine for engine in ENGINES}


def engine_catalog() -> list[dict]:
    return [
        {
            "id": engine.id,
            "label": engine.label,
            "default_base": engine.default_base,
            "key_required": engine.key_required,
            "base_required": engine.base_required,
            "basic_auth": engine.basic_auth,
            "fields": [
                {"name": field.name, "label": field.label, "required": field.required}
                for field in engine.fields
            ],
        }
        for engine in ENGINES
    ]


def canonical_search_base(engine_id: str, base_url: str) -> str:
    engine = BY_ID.get(engine_id)
    if engine is None:
        raise ProviderInputError("search_engine")
    chosen = base_url.strip()
    if chosen == "":
        if engine.default_base is None:
            raise ProviderInputError("search_base")
        chosen = engine.default_base
    if engine.https_only and not chosen.lower().startswith("https://"):
        raise ProviderInputError("search_base")
    return chosen


def validate_search_secret(engine_id: str, secret: str) -> None:
    engine = BY_ID.get(engine_id)
    if engine is None:
        raise ProviderInputError("search_engine")
    stripped = secret.strip()
    if engine.basic_auth:
        login, separator, password = stripped.partition(":")
        if separator != ":" or login == "" or password == "":
            raise ProviderInputError("search_secret")
        return
    if engine.key_required and len(stripped) < 8:
        raise ProviderInputError("search_key")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in secret):
        raise ProviderInputError("search_key")


def clean_search_options(engine_id: str, options: dict[str, str] | None) -> dict[str, str]:
    engine = BY_ID.get(engine_id)
    if engine is None:
        raise ProviderInputError("search_engine")
    raw = options or {}
    if not isinstance(raw, dict):
        raise ProviderInputError("search_option")
    allowed = {field.name for field in engine.fields}
    cleaned: dict[str, str] = {}
    for key, value in raw.items():
        if key not in allowed or not isinstance(value, str):
            raise ProviderInputError("search_option")
        text = value.strip()
        if text == "":
            continue
        if len(text) > 256 or any(ord(ch) < 32 or ord(ch) == 127 for ch in text):
            raise ProviderInputError("search_option")
        cleaned[key] = text
    for field in engine.fields:
        if field.required and field.name not in cleaned:
            raise ProviderInputError("search_option")
    if engine.id == "agentcore":
        tool = cleaned.get("tool_name", "web-search-tool___WebSearch")
        if not tool.endswith("___WebSearch"):
            raise ProviderInputError("search_option")
        cleaned["tool_name"] = tool
    return cleaned
