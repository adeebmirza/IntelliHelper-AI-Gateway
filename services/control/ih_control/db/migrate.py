"""Apply Alembic revisions."""

import os
from pathlib import Path

from alembic import command
from alembic.config import Config


def control_root() -> Path:
    here = Path(__file__).resolve()
    candidates = [
        here.parents[2],
        Path.cwd(),
        Path("/src/services/control"),
    ]
    for path in candidates:
        if (path / "alembic.ini").is_file():
            return path
    raise RuntimeError("alembic.ini not found")


def upgrade(database_url: str) -> None:
    root = control_root()
    os.environ["IH_DATABASE_URL"] = database_url
    cfg = Config(str(root / "alembic.ini"))
    cfg.set_main_option("script_location", str(root / "alembic"))
    cfg.set_main_option("sqlalchemy.url", database_url.replace("%", "%%"))
    command.upgrade(cfg, "head")
    from datetime import date

    from sqlalchemy import create_engine

    from ih_control.usage.partitions import ensure_partitions

    engine = create_engine(database_url)
    with engine.begin() as connection:
        ensure_partitions(connection, date.today())
    engine.dispose()
