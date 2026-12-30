"""Vertex model ids and the Meta Responses translation. No network."""

from ih_control.providers.catalog_list import _parse, list_provider_models
from ih_control.ssrf import SsrfError
from ih_control.providers.litellm_prices import attach_litellm_prices
from ih_control.providers.vertex_route import (
    catalog_id,
    chat_to_responses,
    embed_request,
    embed_to_openai,
    embed_url,
    is_muse,
    muse_responses_url,
    responses_to_chat,
    vertex_upstream_model,
)


def test_catalog_id_keeps_the_publisher() -> None:
    assert catalog_id("publishers/google/models/gemini-helium") == "google/gemini-helium"
    assert catalog_id("gemini-embedding-2") == "google/gemini-embedding-2"
    assert catalog_id("meta/llama-3.3-70b-instruct-maas") == "meta/llama-3.3-70b-instruct-maas"
    assert catalog_id("muse-ember-1.0") == "meta/muse-ember-1.0"


def test_vertex_lists_prefix_google_and_include_muse() -> None:
    listed = _parse(
        "vertex_publisher",
        [
            {
                "publisherModels": [
                    {"name": "publishers/google/models/gemini-helium"},
                    {"name": "publishers/google/models/gemini-embedding-2"},
                ]
            }
        ],
    )
    ids = [item["id"] for item in listed["models"]]
    assert ids[0] == "google/gemini-helium"
    embed = next(item for item in listed["models"] if item["id"] == "google/gemini-embedding-2")
    assert embed["capability"] == "text.embeddings"
    assert "meta/muse-ember-1.0" in ids
    assert "meta/llama-3.3-70b-instruct-maas" not in ids


def test_openapi_vertex_list_prefixes_bare_ids() -> None:
    listed = _parse(
        "vertex",
        [{"data": [{"id": "gemini-helium"}, {"id": "google/gemini-3.5-flash"}]}],
    )
    ids = [item["id"] for item in listed["models"]]
    assert ids[0] == "google/gemini-helium"
    assert ids[1] == "google/gemini-3.5-flash"


def test_bare_gemini_gains_google_and_muse_stays_bare_on_the_wire() -> None:
    assert vertex_upstream_model("gemini-helium") == "google/gemini-helium"
    assert vertex_upstream_model("google/gemini-helium") == "google/gemini-helium"
    assert vertex_upstream_model("meta/muse-ember-1.0") == "muse-ember-1.0"
    assert is_muse("muse-spark-1.3")
    assert not is_muse("meta/llama-3.3-70b-instruct-maas")


def test_muse_url_and_body() -> None:
    url = muse_responses_url(
        "https://aiplatform.googleapis.com/v1beta1/projects/demo-project/locations/us-central1/endpoints/openapi"
    )
    assert url == (
        "https://aiplatform.googleapis.com/v1/projects/demo-project/locations/global"
        "/publishers/meta/v1/responses"
    )
    body = chat_to_responses(
        {
            "model": "meta/muse-ember-1.0",
            "messages": [{"role": "user", "content": "ping"}],
            "max_tokens": 64,
        },
        "meta/muse-ember-1.0",
        probe=True,
    )
    assert body["model"] == "muse-ember-1.0"
    assert body["input"] == "ping"
    assert body["stream"] is False
    assert body["reasoning"] == {"effort": "minimal"}
    chat = responses_to_chat(
        {"id": "resp_1", "output_text": "pong", "usage": {"input_tokens": 2, "output_tokens": 1}},
        "muse-ember-1.0",
    )
    assert chat["choices"][0]["message"]["content"] == "pong"
    assert chat["usage"]["total_tokens"] == 3


def test_embeddings_use_the_native_method() -> None:
    method, body = embed_request("google/gemini-embedding-2", {"input": "ping"})
    assert method == "embedContent"
    assert body["content"]["parts"][0]["text"] == "ping"
    url = embed_url(
        "https://aiplatform.googleapis.com/v1beta1/projects/demo/locations/global/endpoints/openapi",
        "gemini-embedding-2",
        method,
    )
    assert url.endswith("/publishers/google/models/gemini-embedding-2:embedContent")
    translated = embed_to_openai({"embedding": {"values": [0.1, 0.2]}}, "gemini-embedding-2")
    assert translated is not None
    assert translated["data"][0]["embedding"] == [0.1, 0.2]


def test_litellm_fallback_stores_publisher_ids() -> None:
    def fail_dns(_host: str, _port: int) -> list[str]:
        raise SsrfError("dns")

    listed = list_provider_models(
        provider="vertex_ai",
        base_url="https://aiplatform.googleapis.com/v1beta1/projects/demo/locations/global/endpoints/openapi",
        secret="not-a-service-account-secret",
        allow_insecure=False,
        resolve=fail_dns,
        price_table={
            "vertex_ai/gemini-helium": {
                "litellm_provider": "vertex_ai",
                "mode": "chat",
                "input_cost_per_token": 1.5e-06,
                "output_cost_per_token": 7.5e-06,
            }
        },
    )
    ids = [item["id"] for item in listed["models"]]
    assert "gemini-helium" not in ids
    assert "google/gemini-helium" in ids
    assert "meta/muse-ember-1.0" in ids


def test_vertex_price_matches_the_prefixed_id() -> None:
    stamped = attach_litellm_prices(
        {
            "mode": "list",
            "price_source": "none",
            "note": "",
            "models": [
                {
                    "id": "google/gemini-helium",
                    "label": "gemini-helium",
                    "capability": "text.chat",
                    "input_micro_usd_per_mtok": None,
                    "output_micro_usd_per_mtok": None,
                    "cache_read_micro_usd_per_mtok": None,
                    "cache_write_micro_usd_per_mtok": None,
                }
            ],
        },
        provider="vertex_ai",
        base_url="https://aiplatform.googleapis.com/v1beta1/projects/demo/locations/global/endpoints/openapi",
        price_table={
            "vertex_ai/gemini-helium": {
                "litellm_provider": "vertex_ai",
                "mode": "chat",
                "input_cost_per_token": 1.5e-06,
                "output_cost_per_token": 7.5e-06,
            }
        },
    )
    assert stamped["models"][0]["input_micro_usd_per_mtok"] == 1_500_000
    assert "google/gemini-helium" in stamped["prices"]
