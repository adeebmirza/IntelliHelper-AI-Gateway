"""Vertex request shapes that are not the OpenAI chat path.

Google models on the OpenAI-compatible endpoint need ``publisher/model``.
Meta Muse models are not on that endpoint. They use the global Responses API
and the bare model id.
"""

from __future__ import annotations

import re
from urllib.parse import urlsplit, urlunsplit

_MUSE_PREFIXES = ("muse-ember-", "muse-spark-", "muse-wonder-")
_MUSE_MODELS = (
    "muse-wonder-1.0",
    "muse-spark-1.3",
    "muse-spark-1.2",
    "muse-spark-1.1",
    "muse-ember-1.1",
    "muse-ember-1.0",
)
_OPENAPI = re.compile(
    r"/(?P<version>v1(?:beta1)?)/projects/(?P<project>[^/]+)/locations/[^/]+/endpoints/openapi/?$"
)


def is_muse(model: str) -> bool:
    publisher, bare = _split(model)
    if publisher not in {None, "meta"}:
        return False
    return bare.startswith(_MUSE_PREFIXES)


def muse_bare(model: str) -> str:
    _, bare = _split(model)
    return bare


def vertex_upstream_model(model: str) -> str:
    """Model string Vertex accepts on the endpoint that serves it."""
    if is_muse(model):
        return muse_bare(model)
    if "/" in model:
        return model
    return f"google/{model}"


def catalog_id(name: str) -> str:
    """Turn a Vertex resource name into the id the OpenAI endpoint expects."""
    parts = [part for part in name.split("/") if part]
    if len(parts) >= 2 and parts[-2] == "models":
        publisher = parts[-3] if len(parts) >= 3 else "google"
        return f"{publisher}/{parts[-1]}"
    if len(parts) == 2:
        return f"{parts[0]}/{parts[1]}"
    leaf = parts[-1] if parts else name
    if is_muse(leaf):
        return f"meta/{muse_bare(leaf)}"
    if "/" in leaf:
        return leaf
    return f"google/{leaf}" if leaf else name


def muse_models() -> tuple[str, ...]:
    return _MUSE_MODELS


def embed_url(base_url: str, model: str, method: str) -> str | None:
    """Native embed call. The OpenAI ``/embeddings`` path returns 500 for these models."""
    root = _publisher_root(base_url)
    bare = muse_bare(vertex_upstream_model(model))
    if (
        root is None
        or not _safe_model(bare)
        or method not in {"embedContent", "batchEmbedContents"}
    ):
        return None
    return f"{root}/publishers/google/models/{bare}:{method}"


def embed_request(model: str, payload: dict) -> tuple[str, dict] | None:
    """Return the embed method and body for an OpenAI embeddings request."""
    texts = _embed_texts(payload.get("input"))
    if not texts:
        return None
    bare = muse_bare(vertex_upstream_model(model))
    if len(texts) == 1:
        return "embedContent", {"content": {"role": "user", "parts": [{"text": texts[0]}]}}
    return "batchEmbedContents", {
        "requests": [
            {
                "model": f"publishers/google/models/{bare}",
                "content": {"role": "user", "parts": [{"text": text}]},
            }
            for text in texts
        ]
    }


def embed_to_openai(payload: dict, model: str) -> dict | None:
    vectors = _vectors(payload)
    if not vectors:
        return None
    return {
        "object": "list",
        "model": model,
        "data": [
            {"object": "embedding", "index": index, "embedding": vector}
            for index, vector in enumerate(vectors)
        ],
        "usage": {"prompt_tokens": 0, "total_tokens": 0},
    }


def muse_responses_url(base_url: str) -> str | None:
    """Responses URL on the same host. Muse is served from the global location."""
    parts = urlsplit(base_url)
    match = _OPENAPI.search(parts.path)
    if match is None:
        return None
    project = match.group("project")
    path = f"/v1/projects/{project}/locations/global/publishers/meta/v1/responses"
    return urlunsplit((parts.scheme, parts.netloc, path, "", ""))


def chat_to_responses(payload: dict, model: str, *, probe: bool = False) -> dict:
    """OpenAI chat body to a Meta Responses body. ``probe`` asks for a short answer."""
    body: dict = {
        "model": muse_bare(model or str(payload.get("model") or "")),
        "input": _input_text(payload.get("messages")),
        "stream": False,
    }
    limit = payload.get("max_completion_tokens")
    if not isinstance(limit, int):
        limit = payload.get("max_tokens")
    if isinstance(limit, int) and limit > 0:
        body["max_output_tokens"] = limit
    reasoning = payload.get("reasoning")
    if isinstance(reasoning, dict):
        body["reasoning"] = reasoning
    elif probe:
        body["reasoning"] = {"effort": "minimal"}
    return body


def responses_to_chat(payload: dict, model: str) -> dict:
    """Responses body to the chat completion the console and apps already read."""
    raw_usage = payload.get("usage")
    usage = raw_usage if isinstance(raw_usage, dict) else {}
    prompt = _count(usage, "input_tokens", "prompt_tokens")
    completion = _count(usage, "output_tokens", "completion_tokens")
    response_id = payload.get("id")
    return {
        "id": response_id if isinstance(response_id, str) and response_id else "resp",
        "object": "chat.completion",
        "model": model,
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", "content": _reply_text(payload)},
                "finish_reason": "stop",
            }
        ],
        "usage": {
            "prompt_tokens": prompt,
            "completion_tokens": completion,
            "total_tokens": prompt + completion,
        },
    }


def _publisher_root(base_url: str) -> str | None:
    parts = urlsplit(base_url)
    match = _OPENAPI.search(parts.path)
    if match is None:
        return None
    project = match.group("project")
    location = _location(parts.path) or "global"
    path = f"/v1/projects/{project}/locations/{location}"
    return urlunsplit((parts.scheme, parts.netloc, path, "", ""))


def _location(path: str) -> str | None:
    match = re.search(r"/locations/([^/]+)/endpoints/openapi/?$", path)
    if match is None:
        return None
    location = match.group(1)
    if not re.fullmatch(r"[a-z0-9-]{1,40}", location):
        return None
    return location


def _safe_model(model: str) -> bool:
    return bool(model) and bool(re.fullmatch(r"[A-Za-z0-9._-]{1,200}", model))


def _embed_texts(value: object) -> list[str]:
    if isinstance(value, str) and value:
        return [value]
    if isinstance(value, list):
        texts = [item for item in value if isinstance(item, str) and item]
        if len(texts) == len(value) and texts:
            return texts
    return []


def _vectors(payload: dict) -> list[list]:
    single = payload.get("embedding")
    if isinstance(single, dict) and isinstance(single.get("values"), list):
        return [single["values"]]
    rows = payload.get("embeddings")
    if isinstance(rows, list):
        vectors = []
        for row in rows:
            if isinstance(row, dict) and isinstance(row.get("values"), list):
                vectors.append(row["values"])
        if len(vectors) == len(rows) and vectors:
            return vectors
    return []


def _split(model: str) -> tuple[str | None, str]:
    if "/" not in model:
        return None, model
    publisher, bare = model.split("/", 1)
    return publisher, bare


def _input_text(messages: object) -> str:
    parts: list[tuple[str, str]] = []
    if isinstance(messages, list):
        for message in messages:
            if not isinstance(message, dict):
                continue
            raw_role = message.get("role")
            role = raw_role if isinstance(raw_role, str) else "user"
            text = _content_text(message.get("content"))
            if text:
                parts.append((role, text))
    if len(parts) == 1 and parts[0][0] == "user":
        return parts[0][1]
    return "\n".join(f"{role}: {text}" for role, text in parts)


def _content_text(content: object) -> str:
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    chunks: list[str] = []
    for part in content:
        if isinstance(part, str):
            chunks.append(part)
        elif isinstance(part, dict) and isinstance(part.get("text"), str):
            chunks.append(part["text"])
    return "\n".join(chunks)


def _reply_text(payload: dict) -> str:
    output = payload.get("output_text")
    if isinstance(output, str) and output.strip():
        return output
    rows = payload.get("output")
    chunks: list[str] = []
    if isinstance(rows, list):
        for row in rows:
            if isinstance(row, str):
                chunks.append(row)
            elif isinstance(row, dict):
                text = _content_text(row.get("content"))
                if text:
                    chunks.append(text)
                elif isinstance(row.get("text"), str):
                    chunks.append(row["text"])
    return "\n".join(chunks)


def _count(usage: dict, primary: str, fallback: str) -> int:
    for key in (primary, fallback):
        value = usage.get(key)
        if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
            return value
    return 0
