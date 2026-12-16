"""Generate snapshot pydantic models. The output is gitignored and not edited by hand."""

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCHEMA = ROOT / "contracts" / "snapshot.schema.json"
OUTPUT = ROOT / "services" / "control" / "ih_control" / "snapshot" / "models.py"


def generate(output: Path) -> None:
    output.parent.mkdir(parents=True, exist_ok=True)
    command = [
        sys.executable,
        "-m",
        "datamodel_code_generator",
        "--input",
        str(SCHEMA),
        "--input-file-type",
        "jsonschema",
        "--output",
        str(output),
        "--output-model-type",
        "pydantic_v2.BaseModel",
        "--target-python-version",
        "3.12",
        "--use-standard-collections",
        "--use-union-operator",
        "--disable-timestamp",
        "--extra-fields",
        "ignore",
        "--formatters",
        "black",
        "isort",
    ]
    subprocess.run(command, check=True)
    redact_provider_secret(output)


def redact_provider_secret(output: Path) -> None:
    text = output.read_text(encoding="utf-8")
    old = "    secret: str\n"
    new = "    secret: str = Field(repr=False)\n"
    count = text.count(old)
    if count != 1:
        raise SystemExit(f"expected one provider secret field in {output}, found {count}")
    text = text.replace(old, new, 1)
    marker = "from pydantic import "
    start = text.find(marker)
    if start < 0:
        raise SystemExit("pydantic import is missing from generated models")
    end = text.find("\n", start)
    line = text[start:end]
    if "Field" not in line:
        text = text[:end] + ", Field" + text[end:]
    output.write_text(text, encoding="utf-8")


def main() -> None:
    generate(OUTPUT)


if __name__ == "__main__":
    main()
