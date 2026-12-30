"""Ask an upstream API whether a model id answers, without keeping the secret."""

import base64
import json
import re
from dataclasses import dataclass
from urllib.parse import urlsplit

import httpx

from ih_control.providers.google_token import TokenError, resolve_bearer
from ih_control.providers.vertex_route import (
    chat_to_responses,
    embed_request,
    embed_to_openai,
    embed_url,
    is_muse,
    muse_responses_url,
    responses_to_chat,
    vertex_upstream_model,
)
from ih_control.ssrf import SsrfError, normalize_base_url

_CHAT = {"text.chat", "text.completions"}
_PING = "Reply with the single word pong."
_IMAGE_PROMPT = "A simple red circle on a white background."
_STATUS_LABELS = {
    "RESOURCE_EXHAUSTED": "Quota exceeded",
    "NOT_FOUND": "Not found",
    "INVALID_ARGUMENT": "Rejected",
    "PERMISSION_DENIED": "Not allowed",
    "UNAUTHENTICATED": "Not allowed",
    "UNAVAILABLE": "Busy",
    "DEADLINE_EXCEEDED": "Timed out",
}


@dataclass(frozen=True)
class ProbeResult:
    ok: bool
    http_status: int
    message: str
    prompt: str | None = None
    reply: str | None = None
    image: str | None = None
    error: dict | None = None


def probe_model(
    *,
    base_url: str,
    secret: str,
    provider: str,
    anthropic_version: str | None,
    model: str,
    capability: str,
    allow_insecure: bool,
    resolve,
    generate: bool = False,
) -> ProbeResult:
    try:
        pinned = normalize_base_url(base_url, allow_insecure=allow_insecure, resolve=resolve)
    except SsrfError as err:
        return ProbeResult(False, 0, err.code)

    try:
        token = resolve_bearer(provider, secret)
    except TokenError:
        return ProbeResult(False, 0, "The Vertex access token could not be minted.")

    base = pinned.base_url.rstrip("/")
    headers = {"content-type": "application/json"}
    if provider.startswith("anthropic"):
        headers["x-api-key"] = secret
        headers["anthropic-version"] = anthropic_version or "2023-06-01"
    else:
        headers["authorization"] = f"Bearer {token}"

    if capability == "image.generate" and generate:
        url = f"{base}/images/generations"
        payload: dict | None = {
            "model": _wire_model(provider, model),
            "prompt": _IMAGE_PROMPT,
            "response_format": "b64_json",
            "n": 1,
        }
    elif capability == "text.embeddings" and provider == "vertex_ai":
        native = embed_request(model, {"input": "ping"})
        native_url = embed_url(base, model, native[0]) if native else None
        if native is None or native_url is None:
            return ProbeResult(False, 0, "This Vertex URL has no embeddings path.")
        url = native_url
        payload = native[1]
    elif capability == "text.embeddings":
        url = f"{base}/embeddings"
        payload = {"model": _wire_model(provider, model), "input": "ping"}
    elif capability in _CHAT and provider == "vertex_ai" and is_muse(model):
        muse_url = muse_responses_url(base)
        if muse_url is None:
            return ProbeResult(False, 0, "This Vertex URL has no Meta Responses path.")
        url = muse_url
        payload = chat_to_responses(
            {
                "model": model,
                "messages": [{"role": "user", "content": _PING}],
                "max_tokens": 64,
            },
            model,
            probe=True,
        )
    elif capability in _CHAT:
        url = f"{base}/chat/completions"
        payload = {
            "model": _wire_model(provider, model),
            "messages": [{"role": "user", "content": _PING}],
            "max_tokens": 64,
        }
    else:
        url = f"{base}/models/{model}"
        payload = None

    try:
        with httpx.Client(timeout=60.0 if generate else 25.0, follow_redirects=False) as client:
            if payload is None:
                response = client.get(url, headers=headers)
            else:
                response = client.post(url, headers=headers, json=payload)
    except httpx.TimeoutException:
        return ProbeResult(False, 0, "The provider did not respond.")
    except httpx.HTTPError:
        return ProbeResult(False, 0, "The provider could not be reached.")

    if len(response.content) > 4_000_000:
        return ProbeResult(
            False,
            response.status_code,
            "The provider response was too large to show.",
        )
    text = response.text
    for hidden in (secret, token):
        if hidden:
            text = text.replace(hidden, "[redacted]")
    if 200 <= response.status_code < 300:
        if provider == "vertex_ai" and capability in _CHAT and is_muse(model):
            text = _translated(text, lambda payload: responses_to_chat(payload, model))
        elif provider == "vertex_ai" and capability == "text.embeddings":
            text = _translated(text, lambda payload: embed_to_openai(payload, model))
        if capability == "text.embeddings":
            try:
                embedded = json.loads(text) if text else {}
            except json.JSONDecodeError:
                embedded = {}
            count = _embedding_count(embedded if isinstance(embedded, dict) else {})
            reply = f"{count} numbers" if count else "An embedding"
            return ProbeResult(
                True,
                response.status_code,
                f"Embedding returned {reply}.",
                "ping",
                reply,
            )
        if capability == "image.generate" and generate:
            image = _image_data_url(text)
            if image is None:
                return ProbeResult(
                    False,
                    response.status_code,
                    "The provider did not return an image.",
                )
            return ProbeResult(
                True,
                response.status_code,
                "Image generated.",
                _IMAGE_PROMPT,
                "Image generated.",
                image,
            )
        prompt, reply, message = _success_detail(capability, text[:4000])
        return ProbeResult(True, response.status_code, message, prompt, reply)
    summary, problem = _provider_problem(text[:8000], response.status_code)
    return ProbeResult(False, response.status_code, summary, error=problem)


def _translated(text: str, convert) -> str:
    try:
        payload = json.loads(text) if text else {}
    except json.JSONDecodeError:
        return text
    if not isinstance(payload, dict):
        return text
    translated = convert(payload)
    if not isinstance(translated, dict):
        return text
    return json.dumps(translated)


def _wire_model(provider: str, model: str) -> str:
    if provider == "vertex_ai":
        return vertex_upstream_model(model)
    return model


def _success_detail(capability: str, text: str) -> tuple[str | None, str | None, str]:
    try:
        payload = json.loads(text) if text else {}
    except json.JSONDecodeError:
        payload = {}
    if not isinstance(payload, dict):
        payload = {}
    if capability == "text.embeddings":
        count = _embedding_count(payload)
        reply = f"{count} numbers" if count else "An embedding"
        return "ping", reply, f"Embedding returned {reply}."
    if capability in _CHAT:
        reply = _chat_reply(payload) or "No text came back."
        return _PING, reply, reply
    return None, None, "The provider recognizes this model id."


def _chat_reply(payload: dict) -> str:
    choices = payload.get("choices")
    if isinstance(choices, list) and choices and isinstance(choices[0], dict):
        message = choices[0].get("message") or {}
        if isinstance(message, dict):
            text = _text(message.get("content"))
            if text:
                return text
    return _text(payload.get("content"))


def _text(content: object) -> str:
    if isinstance(content, str):
        text = " ".join(content.split())
    elif isinstance(content, list):
        parts: list[str] = []
        for part in content:
            if isinstance(part, str):
                parts.append(part)
            elif isinstance(part, dict) and isinstance(part.get("text"), str):
                parts.append(part["text"])
        text = " ".join(" ".join(parts).split())
    else:
        return ""
    if len(text) > 200:
        return text[:200].rstrip() + "…"
    return text


def _embedding_count(payload: dict) -> int:
    data = payload.get("data")
    if isinstance(data, list) and data and isinstance(data[0], dict):
        embedding = data[0].get("embedding")
        if isinstance(embedding, list):
            return len(embedding)
    return 0


def _image_data_url(text: str) -> str | None:
    try:
        payload = json.loads(text) if text else {}
    except json.JSONDecodeError:
        return None
    if not isinstance(payload, dict):
        return None
    data = payload.get("data")
    if not isinstance(data, list) or not data or not isinstance(data[0], dict):
        return None
    raw = data[0].get("b64_json")
    if not isinstance(raw, str) or not 32 <= len(raw) <= 3_000_000:
        return None
    try:
        blob = base64.b64decode(raw, validate=False)
    except Exception:
        return None
    if blob.startswith(b"\x89PNG"):
        mime = "image/png"
    elif blob.startswith(b"\xff\xd8"):
        mime = "image/jpeg"
    elif blob.startswith(b"RIFF") and b"WEBP" in blob[:16]:
        mime = "image/webp"
    else:
        mime = "image/png"
    return f"data:{mime};base64,{raw}"


def _provider_problem(text: str, status: int) -> tuple[str, dict]:
    """Turn a provider error body into a short summary plus structured fields."""
    raw = text.strip()
    payload: object
    try:
        payload = json.loads(raw) if raw else None
    except json.JSONDecodeError:
        payload = None
    if isinstance(payload, list) and payload:
        payload = payload[0]
    code = status or None
    status_name = ""
    message = ""
    if isinstance(payload, dict):
        error = payload.get("error")
        if isinstance(error, dict):
            if isinstance(error.get("code"), int):
                code = error["code"]
            status_name = str(error.get("status") or "")
            message = str(error.get("message") or "")
        elif isinstance(error, str):
            message = error
        elif isinstance(payload.get("message"), str):
            message = payload["message"]
    if not message:
        message = raw
    summary, detail, links = _split_message(message)
    if not summary:
        summary = f"The provider returned {status or 'an error'}."
    return summary, {
        "code": code or None,
        "status": _STATUS_LABELS.get(status_name) or _status_from_code(code) or None,
        "summary": summary,
        "detail": detail,
        "links": links,
    }


def _status_from_code(code: int | None) -> str:
    if code == 429:
        return "Quota exceeded"
    if code == 404:
        return "Not found"
    if code in {401, 403}:
        return "Not allowed"
    if code == 400:
        return "Rejected"
    if code in {408, 504}:
        return "Timed out"
    if code == 503:
        return "Busy"
    return ""


def _split_message(message: str) -> tuple[str, str | None, list[dict]]:
    text = " ".join(message.split())
    links = []
    for match in re.findall(r"https://[^\s]+", text):
        href = match.rstrip(".,)")
        if href not in {item["href"] for item in links}:
            links.append({"href": href, "label": _link_label(href)})
        if len(links) == 3:
            break
    body = text
    for item in links:
        body = body.replace(item["href"], " ")
    detail = None
    if "*" in body:
        head, tail = body.split("*", 1)
        body = head
        detail = _quota_detail(tail)
    body = re.sub(r"(?i)for more information on this error,?", " ", body)
    body = re.sub(r"(?i)to monitor your current usage,?", " ", body)
    body = re.sub(r"(?i)head to:", " ", body)
    body = re.sub(r"(?i)\bsee\b", " ", body)
    body = " ".join(body.split()).strip(" .,-")
    summary = body
    if ". " in body:
        summary = body.split(". ", 1)[0].rstrip(".")
    if summary and not summary.endswith("."):
        summary += "."
    return summary, detail, links


def _quota_detail(tail: str) -> str | None:
    metric = re.search(r"metric:\s*([^,]+)", tail)
    limit = re.search(r"limit:\s*([^,]+)", tail)
    model = re.search(r"model:\s*([^,]+)", tail)
    description = re.search(r"description:\s*(.+?)(?:\s+See\b|$)", tail, flags=re.I)
    parts: list[str] = []
    if description:
        sentence = description.group(1).strip().rstrip(".")
        if sentence:
            parts.append(sentence + ".")
    elif metric:
        name = metric.group(1).strip().rsplit("/", 1)[-1].replace("_", " ")
        parts.append(name[:1].upper() + name[1:] + ".")
    if limit:
        parts.append(f"Limit {limit.group(1).strip()}.")
    if model:
        parts.append(f"Model {model.group(1).strip()}.")
    text = " ".join(parts).strip()
    return text or None


def _link_label(url: str) -> str:
    if "rate-limits" in url:
        return "Rate limits"
    if "rate-limit" in url:
        return "Usage"
    host = urlsplit(url).netloc.removeprefix("www.")
    return host or "Details"
