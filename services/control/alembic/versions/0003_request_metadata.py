"""Request metadata. One row per request, written by the usage task.

`body_object_key` stays null unless the org opted in to redacted body upload.
"""

from alembic import op

revision = "0003"
down_revision = "0002"
branch_labels = None
depends_on = None

UPGRADE_SQL = """
create table request_metadata (
  created_at timestamptz not null,
  request_id uuid not null,
  org_id uuid not null,
  team_id uuid not null,
  project_id uuid not null,
  key_id bytea not null,
  protocol text not null,
  route text not null,
  public_model text,
  status text not null,
  http_status int,
  latency_ms int,
  ttfb_ms int,
  stream boolean not null,
  error_code text,
  body_object_key text,
  primary key (created_at, request_id)
) partition by range (created_at)
"""

DOWNGRADE_TABLES = ("request_metadata",)


def _statements(sql: str) -> list[str]:
    return [part.strip() for part in sql.split(";") if part.strip()]


def upgrade() -> None:
    for statement in _statements(UPGRADE_SQL):
        op.execute(statement)


def downgrade() -> None:
    for name in DOWNGRADE_TABLES:
        op.execute(f"drop table if exists {name} cascade")
