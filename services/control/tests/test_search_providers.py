"""Search engine catalog: a custom base URL replaces the vendor default."""

import pytest

from ih_control.providers.catalog import protocol_family
from ih_control.providers.errors import ProviderInputError
from ih_control.providers.search import (
    ENGINES,
    canonical_search_base,
    clean_search_options,
    validate_search_secret,
)


def test_every_engine_accepts_an_operator_base_url() -> None:
    assert protocol_family("search") == "search"
    assert len(ENGINES) == 24
    custom = "https://search.example.com/selfhosted"
    for engine in ENGINES:
        assert canonical_search_base(engine.id, custom) == custom


def test_an_empty_base_uses_the_vendor_default() -> None:
    assert canonical_search_base("perplexity", "  ") == "https://api.perplexity.ai"
    assert canonical_search_base("brave", "") == "https://api.search.brave.com/res/v1/web/search"


def test_engines_without_a_vendor_host_require_a_base_url() -> None:
    for engine_id in ("searxng", "agentcore", "bing_grounding"):
        with pytest.raises(ProviderInputError) as err:
            canonical_search_base(engine_id, "")
        assert err.value.code == "search_base"
        assert canonical_search_base(engine_id, "https://search.internal.example") == (
            "https://search.internal.example"
        )


def test_web_iq_and_bing_reject_plaintext() -> None:
    for engine_id in ("webiq", "bing_grounding"):
        with pytest.raises(ProviderInputError) as err:
            canonical_search_base(engine_id, "http://search.example.com")
        assert err.value.code == "search_base"


def test_google_requires_cx_and_dataforseo_requires_login_password() -> None:
    with pytest.raises(ProviderInputError) as missing:
        clean_search_options("google_pse", {})
    assert missing.value.code == "search_option"
    assert clean_search_options("google_pse", {"cx": "engine-id"}) == {"cx": "engine-id"}

    with pytest.raises(ProviderInputError) as secret:
        validate_search_secret("dataforseo", "only-a-password")
    assert secret.value.code == "search_secret"
    validate_search_secret("dataforseo", "login:password")


def test_agentcore_tool_name_keeps_the_websearch_suffix() -> None:
    assert clean_search_options("agentcore", None) == {"tool_name": "web-search-tool___WebSearch"}
    with pytest.raises(ProviderInputError) as err:
        clean_search_options("agentcore", {"tool_name": "web-search-tool"})
    assert err.value.code == "search_option"


def test_keyless_engines_accept_an_empty_secret() -> None:
    validate_search_secret("duckduckgo", "")
    validate_search_secret("searxng", "")
    validate_search_secret("you_com", "")
    with pytest.raises(ProviderInputError) as err:
        validate_search_secret("tavily", "short")
    assert err.value.code == "search_key"


def test_unknown_engine_is_rejected() -> None:
    with pytest.raises(ProviderInputError) as err:
        canonical_search_base("litellm_proxy", "https://search.example.com")
    assert err.value.code == "search_engine"
