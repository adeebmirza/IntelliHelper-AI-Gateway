"""Call names stay attached to one model."""

import uuid

from ih_control.model_names import (
    AliasError,
    claim_conflict,
    normalize_call_name,
    route_name_conflict,
)


def test_call_name_keeps_spaces_and_rejects_a_slash():
    assert normalize_call_name("  Adeeb   model ") == "Adeeb model"
    try:
        normalize_call_name("adeeb/model")
    except AliasError as err:
        assert err.code == "alias"
    else:
        raise AssertionError("slash should be rejected")


def test_a_name_cannot_point_at_two_models():
    owner = uuid.uuid4()
    other = uuid.uuid4()
    aliases = [(owner, "Adeeb model"), (other, None)]
    assert (
        route_name_conflict(
            "Adeeb model",
            (other,),
            aliases=aliases,
            routes=[],
        )
        == "alias_taken"
    )
    assert (
        route_name_conflict(
            "Adeeb model",
            (owner,),
            aliases=aliases,
            routes=[],
        )
        is None
    )
    assert (
        route_name_conflict(
            "other-name",
            (owner,),
            aliases=aliases,
            routes=[],
        )
        == "alias_linked"
    )
    assert (
        route_name_conflict(
            "Adeeb model",
            (owner, other),
            aliases=aliases,
            routes=[],
        )
        is None
    )


def test_a_backup_target_can_share_the_call_name():
    owner = uuid.uuid4()
    backup = uuid.uuid4()
    other = uuid.uuid4()
    aliases = [(owner, "Adeeb model"), (backup, None), (other, "Other")]
    assert (
        route_name_conflict(
            "Adeeb model",
            (owner, backup),
            aliases=aliases,
            routes=[("Adeeb model", (owner,))],
        )
        is None
    )
    assert (
        route_name_conflict(
            "Adeeb model",
            (owner, other),
            aliases=aliases,
            routes=[("Adeeb model", (owner,))],
        )
        == "alias_linked"
    )


def test_claim_rejects_another_models_provider_id():
    owner = uuid.uuid4()
    other = uuid.uuid4()
    conflict = claim_conflict(
        "gemini-3.1-flash-lite",
        owner,
        aliases=[(owner, None), (other, None)],
        provider_models=[(owner, "custom-upstream"), (other, "gemini-3.1-flash-lite")],
        routes=[],
    )
    assert conflict == "alias_taken"
    assert (
        claim_conflict(
            "Adeeb model",
            owner,
            aliases=[(owner, None), (other, "Something else")],
            provider_models=[(owner, "gemini-3.1-flash-lite"), (other, "gemini-3.5-flash")],
            routes=[("gemini-3.1-flash-lite", (owner,))],
        )
        is None
    )
