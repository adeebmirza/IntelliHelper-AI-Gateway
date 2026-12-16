import json
from pathlib import Path

import pytest
import yaml
from jsonschema import Draft7Validator
from jsonschema.exceptions import ValidationError

from ih_control.snapshot.models import Snapshot

ROOT = Path(__file__).resolve().parents[3]
FIXTURES = ROOT / "contracts" / "fixtures" / "snapshot"
SCHEMA = json.loads((ROOT / "contracts" / "snapshot.schema.json").read_text(encoding="utf-8"))
VALIDATOR = Draft7Validator(SCHEMA, format_checker=Draft7Validator.FORMAT_CHECKER)
OPENAPI = ROOT / "contracts" / "control.openapi.yaml"


def test_fixtures_validate_and_deserialize() -> None:
    for path in sorted(FIXTURES.glob("*.json")):
        document = json.loads(path.read_text(encoding="utf-8"))
        VALIDATOR.validate(document)
        snapshot = Snapshot.model_validate(document)
        assert snapshot.schema_major == 1
        rendered = repr(snapshot)
        assert "fixture-provider-secret" not in rendered


def test_unknown_key_is_ignored_by_the_model_and_rejected_by_the_schema() -> None:
    document = json.loads((FIXTURES / "minimal.json").read_text(encoding="utf-8"))
    document["future_minor_field"] = {"kept": False}
    with pytest.raises(ValidationError):
        VALIDATOR.validate(document)
    snapshot = Snapshot.model_validate(document)
    dumped = snapshot.model_dump()
    assert "future_minor_field" not in dumped
    assert snapshot.revision == 1


def test_checked_in_openapi_matches_the_app() -> None:
    from ih_control.main import app

    document = yaml.safe_load(OPENAPI.read_text(encoding="utf-8"))
    assert document == app.openapi()
    assert "/internal/snapshot" not in document["paths"]
