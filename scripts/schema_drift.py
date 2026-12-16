"""Regenerate snapshot types twice and fail if the outputs differ or a fixture is rejected.

Generated files are gitignored, so a clean `git diff` does not see them. This script
diffs two generations, validates fixtures, and then runs `git diff --exit-code`
on the tracked tree when this directory is a git checkout.
"""

import difflib
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from jsonschema import Draft7Validator

ROOT = Path(__file__).resolve().parents[1]
SCHEMA_PATH = ROOT / "contracts" / "snapshot.schema.json"
FIXTURES = ROOT / "contracts" / "fixtures" / "snapshot"
RUST_OUT = ROOT / "crates" / "ih-core" / "src" / "snapshot_gen.rs"
PY_OUT = ROOT / "services" / "control" / "ih_control" / "snapshot" / "models.py"


def run(command: list[str]) -> None:
    subprocess.run(command, cwd=ROOT, check=True)


def generate_python(dest: Path) -> None:
    sys.path.insert(0, str(ROOT / "scripts"))
    from generate_models import generate

    generate(dest)


def diff_text(label: str, left: str, right: str) -> None:
    if left == right:
        return
    delta = "".join(
        difflib.unified_diff(
            left.splitlines(keepends=True),
            right.splitlines(keepends=True),
            fromfile=f"{label}.1",
            tofile=f"{label}.2",
        )
    )
    raise SystemExit(f"schema-drift: {label} is not deterministic\n{delta}")


def validate_fixtures() -> None:
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    validator = Draft7Validator(schema, format_checker=Draft7Validator.FORMAT_CHECKER)
    paths = sorted(FIXTURES.glob("*.json"))
    if not paths:
        raise SystemExit("schema-drift: no snapshot fixtures")
    for path in paths:
        validator.validate(json.loads(path.read_text(encoding="utf-8")))
        print(f"schema-drift: validated {path.relative_to(ROOT)}")


def python_roundtrip() -> None:
    sys.path.insert(0, str(ROOT / "services" / "control"))
    from ih_control.snapshot.models import Snapshot

    for path in sorted(FIXTURES.glob("*.json")):
        Snapshot.model_validate_json(path.read_text(encoding="utf-8"))


def rust_roundtrip() -> None:
    run(["cargo", "test", "-p", "ih-core", "--test", "snapshot_fixture"])
    first = RUST_OUT.read_text(encoding="utf-8")
    RUST_OUT.unlink()
    run(["cargo", "clean", "-p", "ih-core"])
    run(["cargo", "test", "-p", "ih-core", "--test", "snapshot_fixture"])
    second = RUST_OUT.read_text(encoding="utf-8")
    diff_text("snapshot_gen.rs", first, second)


def git_diff_clean() -> None:
    probe = subprocess.run(
        ["git", "rev-parse", "--is-inside-work-tree"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    if probe.returncode != 0:
        print("schema-drift: not a git checkout; skipped git diff --exit-code")
        return
    subprocess.run(["git", "diff", "--exit-code"], cwd=ROOT, check=True)
    print("schema-drift: git diff --exit-code is clean")


def main() -> None:
    if shutil.which("cargo") is None:
        raise SystemExit("schema-drift: cargo is not on PATH")
    with tempfile.TemporaryDirectory() as tmp:
        first = Path(tmp) / "models.py"
        second = Path(tmp) / "models-again.py"
        generate_python(first)
        generate_python(second)
        diff_text(
            "models.py",
            first.read_text(encoding="utf-8"),
            second.read_text(encoding="utf-8"),
        )
        generate_python(PY_OUT)
    validate_fixtures()
    python_roundtrip()
    rust_roundtrip()
    git_diff_clean()
    print("schema-drift: ok")


if __name__ == "__main__":
    main()
