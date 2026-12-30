"""List upstream model ids.

Prices come from LiteLLM's public map after the list returns. Amazon Bedrock's
runtime API has no model list for a bearer API key, so that dropdown comes
from the same map.
"""

from __future__ import annotations

from urllib.parse import urlencode, urlsplit, urlunsplit

import httpx

from ih_control.providers.google_token import TokenError, resolve_bearer
from ih_control.providers.litellm_prices import attach_litellm_prices
from ih_control.providers.vertex_route import catalog_id, muse_models
from ih_control.ssrf import SsrfError, normalize_base_url

_MAX_MODELS = 500
_MAX_BYTES = 2_000_000


def list_provider_models(
    *,
    provider: str,
    base_url: str,
    secret: str,
    allow_insecure: bool,
    resolve,
    price_table: dict | None = None,
) -> dict:
    catalog = _list_upstream(
        provider=provider,
        base_url=base_url,
        secret=secret,
        allow_insecure=allow_insecure,
        resolve=resolve,
    )
    priced = attach_litellm_prices(
        catalog, provider=provider, base_url=base_url, price_table=price_table
    )
    if provider == "vertex_ai":
        _finalize_vertex_catalog(priced)
    return priced


def _list_upstream(
    *,
    provider: str,
    base_url: str,
    secret: str,
    allow_insecure: bool,
    resolve,
) -> dict:
    plan = _plan(provider, base_url)
    if plan is None:
        return _manual(_BEDROCK_NOTE)
    try:
        token = resolve_bearer(provider, secret)
    except TokenError:
        return _manual("The Vertex access token could not be minted.")

    pages: list[dict] = []
    url = plan["url"]
    for _ in range(5):
        status, payload, problem = _get_json(
            url,
            provider=provider,
            secret=secret,
            token=token,
            allow_insecure=allow_insecure,
            resolve=resolve,
        )
        if problem is not None:
            return {
                "mode": "list",
                "price_source": "none",
                "note": problem,
                "models": [],
            }
        if status == 401 or status == 403:
            return _manual("The provider rejected this key.")
        if status < 200 or status >= 300 or not isinstance(payload, dict):
            if plan["kind"] == "vertex" and pages == []:
                plan = {"kind": "vertex_publisher", "url": _vertex_publisher_url(base_url)}
                url = plan["url"]
                continue
            return _manual("The provider did not return a model list. Type the model id.")
        pages.append(payload)
        token_page = payload.get("nextPageToken")
        if plan["kind"] != "google" or not isinstance(token_page, str) or token_page == "":
            break
        url = _with_query(plan["url"], urlencode({"pageToken": token_page}))
    return _parse(plan["kind"], pages)


def parse_openai_list(payload: dict) -> list[dict]:
    rows = payload.get("data")
    if not isinstance(rows, list):
        return []
    models = []
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("id"), str):
            continue
        models.append(
            _row(row["id"], _label(row), _capability(row["id"], _modality(row), None), None)
        )
    return models


def parse_google_models(payload: dict) -> list[dict]:
    rows = payload.get("models")
    if not isinstance(rows, list):
        return []
    models = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        name = row.get("name")
        if not isinstance(name, str) or name == "":
            continue
        model_id = name.rsplit("/", 1)[-1]
        methods = row.get("supportedGenerationMethods")
        method_list = (
            [item for item in methods if isinstance(item, str)] if isinstance(methods, list) else []
        )
        display = row.get("displayName")
        label = display if isinstance(display, str) else model_id
        models.append(_row(model_id, label, _capability(model_id, None, method_list), None))
    return models


def _parse(kind: str, pages: list[dict]) -> dict:
    if kind == "google":
        models: list[dict] = []
        for page in pages:
            models.extend(parse_google_models(page))
        return _listed(models, "none", _GOOGLE_NOTE)
    if kind == "vertex_publisher":
        models = []
        for page in pages:
            models.extend(_vertex_rows(parse_google_models(page)))
            models.extend(_vertex_rows(_publisher_models(page)))
        models.extend(_muse_rows())
        return _listed(models, "none", _GOOGLE_NOTE)
    if kind == "vertex":
        models = _vertex_rows(parse_openai_list(_merge_data(pages)))
        models.extend(_muse_rows())
        return _listed(models, "none", _OPENAI_NOTE)
    models = parse_openai_list(_merge_data(pages))
    note = _MANTLE_NOTE if kind == "mantle" else _OPENAI_NOTE
    return _listed(models, "none", note)


def _plan(provider: str, base_url: str) -> dict | None:
    if provider == "bedrock":
        return None
    host = urlsplit(base_url).hostname or ""
    if provider == "google_ai_studio":
        return {"kind": "google", "url": "https://generativelanguage.googleapis.com/v1beta/models"}
    if provider == "vertex_ai":
        return {"kind": "vertex", "url": _join(base_url, "models")}
    if provider == "bedrock_mantle":
        return {"kind": "mantle", "url": _mantle_models_url(base_url)}
    if host == "api.tokenfactory.nebius.com":
        return {"kind": "openai", "url": _join(base_url, "models")}
    if provider in {
        "openai",
        "openai_compatible",
        "openrouter",
        "anthropic",
        "anthropic_compatible",
    }:
        return {"kind": "openai", "url": _join(base_url, "models")}
    return {"kind": "openai", "url": _join(base_url, "models")}


def _get_json(url, *, provider, secret, token, allow_insecure, resolve):
    try:
        parts = urlsplit(url)
        pinned = normalize_base_url(
            urlunsplit((parts.scheme, parts.netloc, parts.path, "", "")),
            allow_insecure=allow_insecure,
            resolve=resolve,
        )
    except SsrfError as err:
        return 0, None, err.code
    request_url = pinned.base_url + (f"?{parts.query}" if parts.query else "")
    headers = {"accept": "application/json"}
    if provider.startswith("anthropic"):
        headers["x-api-key"] = secret
        headers["anthropic-version"] = "2023-06-01"
    else:
        headers["authorization"] = f"Bearer {token}"
    try:
        with httpx.Client(timeout=20.0, follow_redirects=False) as client:
            response = client.get(request_url, headers=headers)
    except httpx.HTTPError:
        return 0, None, "The provider could not be reached."
    if len(response.content) > _MAX_BYTES:
        return response.status_code, None, "The model list was too large."
    text = response.text
    for hidden in (secret, token):
        if hidden and hidden in text:
            text = text.replace(hidden, "[redacted]")
    try:
        payload = response.json() if response.content else {}
    except ValueError:
        payload = None
    if isinstance(payload, dict):
        return response.status_code, payload, None
    return response.status_code, None, None


def _row(model_id: str, label: str, capability: str, price: dict | None) -> dict:
    item = {
        "id": model_id[:200],
        "label": label[:200],
        "capability": capability,
        "input_micro_usd_per_mtok": None,
        "output_micro_usd_per_mtok": None,
        "cache_read_micro_usd_per_mtok": None,
        "cache_write_micro_usd_per_mtok": None,
    }
    if price is not None:
        item.update(price)
    return item


def _listed(models: list[dict], source: str, note: str) -> dict:
    unique: list[dict] = []
    seen: set[str] = set()
    for item in models:
        if item["id"] in seen:
            continue
        seen.add(item["id"])
        unique.append(item)
        if len(unique) >= _MAX_MODELS:
            break
    return {"mode": "list", "price_source": source, "note": note, "models": unique}


def _manual(note: str) -> dict:
    return {"mode": "manual", "price_source": "none", "note": note, "models": []}


def _merge_data(pages: list[dict]) -> dict:
    data: list = []
    for page in pages:
        rows = page.get("data")
        if isinstance(rows, list):
            data.extend(rows)
    return {"data": data}


def _publisher_models(payload: dict) -> list[dict]:
    rows = payload.get("publisherModels")
    if not isinstance(rows, list):
        return []
    models = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        name = row.get("name")
        if not isinstance(name, str):
            continue
        model_id = catalog_id(name)
        models.append(_row(model_id, model_id, _capability(model_id, None, None), None))
    return models


def _vertex_rows(rows: list[dict]) -> list[dict]:
    """OpenAI and publisher lists both omit the publisher Vertex requires."""
    models = []
    for row in rows:
        model_id = catalog_id(row["id"])
        if model_id == row["id"]:
            models.append(row)
            continue
        models.append(
            _row(model_id, row.get("label") or model_id, _capability(model_id, None, None), None)
        )
    return models


def _finalize_vertex_catalog(catalog: dict) -> None:
    """Store the id Vertex accepts, including when the list came from LiteLLM."""
    models = []
    seen: set[str] = set()
    for item in catalog.get("models") or []:
        model_id = catalog_id(item["id"])
        if model_id in seen:
            continue
        seen.add(model_id)
        if model_id != item["id"]:
            item = {**item, "id": model_id}
        models.append(item)
    for item in _muse_rows():
        if item["id"] in seen:
            continue
        seen.add(item["id"])
        models.append(item)
    catalog["models"] = models


def _muse_rows() -> list[dict]:
    rows = []
    for model_id in muse_models():
        stored = f"meta/{model_id}"
        rows.append(_row(stored, model_id, "text.chat", None))
    return rows


def _modality(row: dict) -> str | None:
    architecture = row.get("architecture")
    if isinstance(architecture, dict) and isinstance(architecture.get("modality"), str):
        return architecture["modality"]
    return None


def _label(row: dict) -> str:
    name = row.get("name")
    if isinstance(name, str) and name.strip():
        return name.strip()
    return str(row.get("id"))


def _capability(model_id: str, modality: str | None, methods: list[str] | None) -> str:
    mode = (modality or "").lower()
    model = model_id.lower()
    method_text = " ".join(methods or []).lower()
    if "embed" in mode or "embed" in model or "embed" in method_text:
        return "text.embeddings"
    image = (
        mode.endswith("->image")
        or "imagen" in model
        or model.endswith("-image")
        or "-image-" in model
    )
    if image:
        return "image.generate"
    return "text.chat"


def _join(base_url: str, suffix: str) -> str:
    return base_url.rstrip("/") + "/" + suffix


def _with_query(url: str, query: str) -> str:
    parts = urlsplit(url)
    return urlunsplit((parts.scheme, parts.netloc, parts.path, query, ""))


def _mantle_models_url(base_url: str) -> str:
    parts = urlsplit(base_url)
    return urlunsplit((parts.scheme, parts.netloc, "/v1/models", "", ""))


def _vertex_publisher_url(base_url: str) -> str:
    parts = urlsplit(base_url)
    path = parts.path
    marker = "/endpoints/openapi"
    if marker in path:
        path = path.split(marker, 1)[0] + "/publishers/google/models"
    else:
        path = path.rstrip("/") + "/publishers/google/models"
    return urlunsplit((parts.scheme, parts.netloc, path, "", ""))


_BEDROCK_NOTE = (
    "Amazon Bedrock's runtime API does not list models for an API key. "
    "Type the model id from the model card. The price is not in that API, "
    "so enter the USD per million tokens from the Bedrock pricing page, or leave it blank."
)
_GOOGLE_NOTE = (
    "Google lists these model ids and does not include a price. "
    "Enter the USD per million tokens from the Gemini or Vertex pricing page, or leave it blank."
)
_MANTLE_NOTE = (
    "Bedrock Mantle lists these model ids and does not include a price. "
    "Enter the USD per million tokens from the Bedrock pricing page, or leave it blank."
)
_OPENAI_NOTE = (
    "This provider lists model ids and does not include a price. "
    "Enter the USD per million tokens yourself, or leave it blank."
)
