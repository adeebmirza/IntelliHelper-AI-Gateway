"""Usage events, request ids, and rollups.

The data plane does not create partitions. request_metadata stays out until Phase 9.

"""

from alembic import op

revision = "0002"
down_revision = "0001"
branch_labels = None
depends_on = None

UPGRADE_SQL = """
create table usage_rollups (
  bucket_start timestamptz not null,
  org_id uuid not null,
  team_id uuid not null,
  project_id uuid not null,
  key_id bytea not null,
  public_model text not null,
  capability text not null,
  requests bigint not null,
  cancelled bigint not null,
  errors bigint not null,
  input_tokens bigint not null,
  output_tokens bigint not null,
  cache_read_tokens bigint not null,
  cache_write_tokens bigint not null,
  estimated_requests bigint not null,
  cost_micro_usd bigint,
  latency_ms_sum bigint not null,
  latency_ms_max int not null,
  metrics jsonb not null default '{}',
  primary key (bucket_start, key_id, public_model, capability)
);

create table usage_rollups_daily (
  bucket_start date not null,
  org_id uuid not null,
  team_id uuid not null,
  project_id uuid not null,
  key_id bytea not null,
  public_model text not null,
  capability text not null,
  requests bigint not null,
  cancelled bigint not null,
  errors bigint not null,
  input_tokens bigint not null,
  output_tokens bigint not null,
  cache_read_tokens bigint not null,
  cache_write_tokens bigint not null,
  estimated_requests bigint not null,
  cost_micro_usd bigint,
  latency_ms_sum bigint not null,
  latency_ms_max int not null,
  metrics jsonb not null default '{}',
  primary key (bucket_start, key_id, public_model, capability)
);

create table usage_request_ids (
  request_id uuid primary key,
  created_at timestamptz not null
);

create table usage_events (
  id uuid not null,
  created_at timestamptz not null,
  org_id uuid not null,
  team_id uuid not null,
  project_id uuid not null,
  key_id bytea not null,
  request_id uuid not null,
  public_model text not null,
  provider_model text,
  deployment_id uuid,
  capability text not null,
  status text not null,
  http_status int,
  usage_source text not null,
  input_tokens bigint,
  output_tokens bigint,
  cache_read_tokens bigint,
  cache_write_tokens bigint,
  cost_micro_usd bigint,
  latency_ms int,
  ttfb_ms int,
  stream boolean not null,
  metrics jsonb not null default '{}',
  primary key (created_at, id)
) partition by range (created_at);

create unlogged table usage_events_staging (
  like usage_events including defaults
);
"""

DOWNGRADE_TABLES = (
    "usage_events_staging",
    "usage_events",
    "usage_request_ids",
    "usage_rollups_daily",
    "usage_rollups",
)


def _statements(sql: str) -> list[str]:
    return [part.strip() for part in sql.split(";") if part.strip()]


def upgrade() -> None:
    for statement in _statements(UPGRADE_SQL):
        op.execute(statement)


def downgrade() -> None:
    for name in DOWNGRADE_TABLES:
        op.execute(f"drop table if exists {name} cascade")
