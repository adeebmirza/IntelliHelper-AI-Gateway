"""Model-list parsing. These tests do not call a provider or download LiteLLM."""

from ih_control.providers.catalog_list import list_provider_models, parse_google_models
from ih_control.providers.litellm_prices import attach_litellm_prices, per_token_usd_to_micro


def test_litellm_price_is_micro_usd_per_million():
    # $2 per million input is 0.000002 USD per token.
    assert per_token_usd_to_micro(2e-06) == 2_000_000
    assert per_token_usd_to_micro(0) == 0


def test_nebius_id_keeps_its_slash_and_uses_litellm():
    stamped = attach_litellm_prices(
        {"mode": "list", "price_source": "none", "note": "", "models": []},
        provider="openai_compatible",
        base_url="https://api.tokenfactory.nebius.com/v1",
        price_table={
            "nebius/deepseek-ai/DeepSeek-R1": {
                "litellm_provider": "nebius",
                "mode": "chat",
                "input_cost_per_token": 8e-07,
                "output_cost_per_token": 2.4e-06,
            }
        },
    )
    assert stamped["models"][0]["id"] == "deepseek-ai/DeepSeek-R1"
    assert stamped["models"][0]["input_micro_usd_per_mtok"] == 800_000
    assert stamped["models"][0]["output_micro_usd_per_mtok"] == 2_400_000


def test_openrouter_price_keeps_the_vendor_slash():
    stamped = attach_litellm_prices(
        {"mode": "list", "price_source": "none", "note": "", "models": []},
        provider="openrouter",
        base_url="https://openrouter.ai/api/v1",
        price_table={
            "openrouter/anthropic/claude-sonnet-4": {
                "litellm_provider": "openrouter",
                "mode": "chat",
                "input_cost_per_token": 3e-06,
                "output_cost_per_token": 1.5e-05,
            }
        },
    )
    assert stamped["models"][0]["id"] == "anthropic/claude-sonnet-4"
    assert stamped["models"][0]["input_micro_usd_per_mtok"] == 3_000_000


def test_bedrock_dropdown_comes_from_litellm_map():
    table = {
        "bedrock/anthropic.claude-3-5-haiku-20241022-v1:0": {
            "litellm_provider": "bedrock",
            "mode": "chat",
            "input_cost_per_token": 8e-07,
            "output_cost_per_token": 4e-06,
            "cache_read_input_token_cost": 8e-08,
            "cache_creation_input_token_cost": 1e-06,
        },
        "1024-x-1024/50-steps/bedrock/amazon.nova-canvas-v1:0": {
            "litellm_provider": "bedrock",
            "mode": "image_generation",
            "output_cost_per_image": 0.04,
        },
    }
    listed = list_provider_models(
        provider="bedrock",
        base_url="https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1",
        secret="bedrock-api-key-value",
        allow_insecure=False,
        resolve=lambda _host, _port: ["203.0.113.10"],
        price_table=table,
    )
    assert listed["mode"] == "list"
    assert listed["price_source"] == "litellm"
    assert listed["models"][0]["id"] == "anthropic.claude-3-5-haiku-20241022-v1:0"
    assert listed["models"][0]["input_micro_usd_per_mtok"] == 800_000
    assert listed["models"][0]["cache_write_micro_usd_per_mtok"] == 1_000_000
    assert "anthropic.claude-3-5-haiku-20241022-v1:0" in listed["prices"]


def test_google_list_has_ids_and_no_price_until_litellm():
    models = parse_google_models(
        {
            "models": [
                {
                    "name": "models/gemini-2.5-flash",
                    "displayName": "Gemini 2.5 Flash",
                    "supportedGenerationMethods": ["generateContent"],
                },
                {
                    "name": "models/text-embedding-004",
                    "displayName": "Embeddings",
                    "supportedGenerationMethods": ["embedContent"],
                },
            ]
        }
    )
    assert models[0]["id"] == "gemini-2.5-flash"
    assert models[0]["input_micro_usd_per_mtok"] is None
    assert models[1]["capability"] == "text.embeddings"
    stamped = attach_litellm_prices(
        {"mode": "list", "price_source": "none", "note": "", "models": models},
        provider="google_ai_studio",
        base_url="https://generativelanguage.googleapis.com/v1beta/openai",
        price_table={
            "gemini/gemini-2.5-flash": {
                "litellm_provider": "gemini",
                "mode": "chat",
                "input_cost_per_token": 1.5e-07,
                "output_cost_per_token": 6e-07,
            }
        },
    )
    assert stamped["models"][0]["input_micro_usd_per_mtok"] == 150_000
    assert stamped["models"][1]["input_micro_usd_per_mtok"] is None
    assert stamped["price_source"] == "litellm"


def test_bedrock_without_a_price_map_stays_manual():
    listed = list_provider_models(
        provider="bedrock",
        base_url="https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1",
        secret="bedrock-api-key-value",
        allow_insecure=False,
        resolve=lambda _host, _port: ["203.0.113.10"],
        price_table={},
    )
    assert listed["mode"] == "manual"
    assert listed["models"] == []
    assert listed["price_source"] == "none"
