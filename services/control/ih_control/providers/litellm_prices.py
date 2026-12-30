"""Temporary prices from LiteLLM's public model map.

The map is one JSON file on GitHub. No account key is required, so every
user of this control plane gets the same list. It is a published list price,
not the invoice for the user's cloud account.
"""

from __future__ import annotations

import time
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from urllib.parse import urlsplit

import httpx

_URL = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json"
_TTL_SECONDS = 6 * 60 * 60
_MAX_BYTES = 12_000_000
_MILLION = Decimal(1_000_000)
_SKIP = {"sample_spec", "fallback_generalizations"}
_MODES = {"chat", "completion", "embedding", "image_generation"}
_SLUGS = {
    "google_ai_studio": "gemini",
    "vertex_ai": "vertex_ai",
    "bedrock": "bedrock",
    "bedrock_mantle": "bedrock_mantle",
    "openai": "openai",
    "anthropic": "anthropic",
    "openrouter": "openrouter",
}

_cached_map: dict | None = None
_cached_at = 0.0

_NOTE = (
    "Prices are filled from LiteLLM's public model list. "
    "This is temporary. They are published list prices, not this account's invoice. "
    "Change them before saving, or leave them blank."
)
_MISS = (
    "LiteLLM's price list could not be loaded. "
    "Type the USD per million tokens, or leave the price blank."
)


def attach_litellm_prices(
    catalog: dict,
    *,
    provider: str,
    base_url: str,
    price_table: dict | None = None,
) -> dict:
    """Stamp LiteLLM rates onto a provider model list. Does not call the provider."""
    table = load_price_map() if price_table is None else price_table
    slug = litellm_slug(provider, base_url)
    index = provider_prices(slug, table) if slug else {}
    if not index:
        catalog["prices"] = {}
        if price_table is None and not table:
            catalog["note"] = _MISS
        return catalog
    if not catalog.get("models"):
        catalog["models"] = list(index.values())
        catalog["mode"] = "list"
    else:
        for model in catalog["models"]:
            quote = index.get(model["id"])
            if quote is None and "/" in model["id"]:
                quote = index.get(model["id"].rsplit("/", 1)[-1])
            if quote is None:
                continue
            for key in (
                "input_micro_usd_per_mtok",
                "output_micro_usd_per_mtok",
                "cache_read_micro_usd_per_mtok",
                "cache_write_micro_usd_per_mtok",
            ):
                model[key] = quote[key]
    priced = any(item["input_micro_usd_per_mtok"] is not None for item in catalog["models"])
    catalog["price_source"] = "litellm" if priced else catalog.get("price_source", "none")
    catalog["note"] = _NOTE
    catalog["prices"] = {
        model_id: _price_only(row) for model_id, row in index.items()
    }
    return catalog


def litellm_slug(provider: str, base_url: str) -> str | None:
    host = (urlsplit(base_url).hostname or "").lower()
    if host == "api.tokenfactory.nebius.com":
        return "nebius"
    return _SLUGS.get(provider)


def provider_prices(slug: str | None, table: dict) -> dict[str, dict]:
    if not slug:
        return {}
    found: dict[str, dict] = {}
    prefix = f"{slug}/"
    bare: list[tuple[str, dict]] = []
    for key, entry in table.items():
        if key in _SKIP or not isinstance(entry, dict):
            continue
        if entry.get("litellm_provider") != slug:
            continue
        if key.startswith(prefix):
            model_id = key[len(prefix) :]
        elif "/" not in key:
            bare.append((key, entry))
            continue
        else:
            continue
        _put(found, model_id, entry)
    for model_id, entry in bare:
        if model_id not in found:
            _put(found, model_id, entry)
    if slug == "vertex_ai":
        _alias_vertex_prices(found)
    return found


def load_price_map() -> dict:
    """Download the public map and reuse it for six hours."""
    global _cached_map, _cached_at
    if _cached_map is not None and time.monotonic() - _cached_at < _TTL_SECONDS:
        return _cached_map
    try:
        fetched = _download()
    except (httpx.HTTPError, ValueError, OSError):
        return _cached_map or {}
    _cached_map = fetched
    _cached_at = time.monotonic()
    return fetched


def per_token_usd_to_micro(value: object) -> int | None:
    """USD per token, as a JSON number or string, to integer micro-USD per million tokens."""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        text = format(Decimal(str(value)), "f")
    elif isinstance(value, str):
        text = value.strip()
    else:
        return None
    if text == "":
        return None
    try:
        amount = Decimal(text)
    except InvalidOperation:
        return None
    if amount < 0:
        return None
    micro = (amount * _MILLION * _MILLION).quantize(Decimal(1), rounding=ROUND_HALF_UP)
    if micro > Decimal(10**15):
        return None
    return int(micro)


def _download() -> dict:
    with httpx.Client(timeout=20.0, follow_redirects=False) as client:
        response = client.get(_URL, headers={"accept": "application/json"})
    response.raise_for_status()
    if len(response.content) > _MAX_BYTES:
        raise ValueError("price map too large")
    payload = response.json()
    if not isinstance(payload, dict):
        raise ValueError("price map")
    return payload


def _alias_vertex_prices(found: dict[str, dict]) -> None:
    """The picker stores ``google/<id>`` and ``meta/muse-<id>``. Prices are filed under the bare id."""
    extras: dict[str, dict] = {}
    for model_id, row in found.items():
        if model_id.startswith("muse-"):
            extras[f"meta/{model_id}"] = {**row, "id": f"meta/{model_id}"}
        elif "/" not in model_id:
            extras[f"google/{model_id}"] = {**row, "id": f"google/{model_id}"}
    for model_id, row in extras.items():
        found.setdefault(model_id, row)


def _put(found: dict[str, dict], model_id: str, entry: dict) -> None:
    if not model_id or len(model_id) > 200:
        return
    mode = entry.get("mode")
    if mode not in _MODES and mode is not None:
        return
    price = _rates(entry)
    if price["input_micro_usd_per_mtok"] is None and price["output_micro_usd_per_mtok"] is None:
        return
    found[model_id] = {
        "id": model_id,
        "label": model_id,
        "capability": _capability(model_id, mode if isinstance(mode, str) else None),
        **price,
    }


def _rates(entry: dict) -> dict:
    return {
        "input_micro_usd_per_mtok": per_token_usd_to_micro(entry.get("input_cost_per_token")),
        "output_micro_usd_per_mtok": per_token_usd_to_micro(entry.get("output_cost_per_token")),
        "cache_read_micro_usd_per_mtok": per_token_usd_to_micro(
            entry.get("cache_read_input_token_cost")
        ),
        "cache_write_micro_usd_per_mtok": per_token_usd_to_micro(
            entry.get("cache_creation_input_token_cost")
        ),
    }


def _price_only(row: dict) -> dict:
    return {
        "input_micro_usd_per_mtok": row["input_micro_usd_per_mtok"],
        "output_micro_usd_per_mtok": row["output_micro_usd_per_mtok"],
        "cache_read_micro_usd_per_mtok": row["cache_read_micro_usd_per_mtok"],
        "cache_write_micro_usd_per_mtok": row["cache_write_micro_usd_per_mtok"],
    }


def _capability(model_id: str, mode: str | None) -> str:
    if mode == "embedding" or "embed" in model_id.lower():
        return "text.embeddings"
    if mode == "image_generation":
        return "image.generate"
    return "text.chat"
