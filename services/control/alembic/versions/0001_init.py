"""Phase 5 tables through price_table, plus audit_events.

Usage tables and request_metadata are later phases. Revision id is 0001.

"""

from alembic import op

revision = "0001"
down_revision = None
branch_labels = None
depends_on = None

UPGRADE_SQL = """
create table organizations (
  id uuid primary key,
  name text not null,
  slug text not null unique,
  request_body_retention text not null default 'off',
  created_at timestamptz not null,
  updated_at timestamptz not null,
  check (request_body_retention in ('off', 'redacted'))
);

create table users (
  id uuid primary key,
  email text not null unique,
  name text not null,
  password_hash text,
  must_change_password boolean not null default false,
  disabled_at timestamptz,
  created_at timestamptz not null
);

create table sessions (
  id uuid primary key,
  user_id uuid not null references users(id),
  token_hash bytea not null unique,
  csrf_token text not null,
  last_seen_at timestamptz not null,
  absolute_expires_at timestamptz not null,
  created_at timestamptz not null,
  ip inet,
  user_agent text
);
create index sessions_user_id_idx on sessions (user_id);

create table org_memberships (
  org_id uuid not null references organizations(id),
  user_id uuid not null references users(id),
  role text not null check (role in ('owner', 'admin', 'billing', 'member')),
  created_at timestamptz not null,
  primary key (org_id, user_id)
);

create table teams (
  id uuid primary key,
  org_id uuid not null references organizations(id),
  name text not null,
  slug text not null,
  created_at timestamptz not null,
  unique (org_id, slug)
);
create index teams_org_id_idx on teams (org_id);

create table team_memberships (
  team_id uuid not null references teams(id),
  user_id uuid not null references users(id),
  role text not null check (role in ('team_admin', 'developer', 'viewer')),
  created_at timestamptz not null,
  primary key (team_id, user_id)
);

create table projects (
  id uuid primary key,
  org_id uuid not null references organizations(id),
  team_id uuid not null references teams(id),
  name text not null,
  slug text not null,
  environment text not null check (environment in ('production', 'development')),
  ip_allowlist cidr[] not null default '{}',
  created_at timestamptz not null,
  unique (team_id, slug),
  unique (id, org_id, team_id)
);
create index projects_org_id_idx on projects (org_id);
create index projects_team_id_idx on projects (team_id);

create table snapshot_state (
  id int primary key check (id = 1),
  desired_revision bigint not null,
  published_revision bigint not null
);
insert into snapshot_state (id, desired_revision, published_revision) values (1, 0, 0);

create table invitations (
  id uuid primary key,
  org_id uuid not null references organizations(id),
  email text not null,
  org_role text not null check (org_role in ('member', 'admin', 'billing')),
  team_id uuid references teams(id),
  team_role text check (team_role in ('team_admin', 'developer', 'viewer')),
  token_hash bytea not null,
  expires_at timestamptz not null,
  accepted_at timestamptz,
  created_by uuid not null references users(id),
  created_at timestamptz not null,
  check ((team_id is null) = (team_role is null))
);

create table virtual_keys (
  id bytea primary key,
  org_id uuid not null,
  team_id uuid not null,
  project_id uuid not null,
  name text not null,
  key_prefix text not null check (key_prefix in ('ihk_live_', 'ihk_test_')),
  secret_hash bytea not null,
  model_allowlist text[],
  expires_at timestamptz,
  revoked_at timestamptz,
  created_by uuid not null references users(id),
  created_at timestamptz not null,
  foreign key (project_id, org_id, team_id)
    references projects (id, org_id, team_id)
);
create index virtual_keys_project_idx on virtual_keys (project_id) where revoked_at is null;

create table admin_keys (
  id bytea primary key,
  org_id uuid not null references organizations(id),
  name text not null,
  secret_hash bytea not null,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_by uuid not null references users(id),
  created_at timestamptz not null
);

create table provider_credentials (
  id uuid primary key,
  org_id uuid not null references organizations(id),
  name text not null,
  provider text not null check (provider in (
    'openai', 'anthropic', 'openai_compatible', 'anthropic_compatible'
  )),
  base_url text not null,
  anthropic_version_default text,
  ciphertext bytea not null,
  nonce bytea not null,
  dek_wrapped bytea not null,
  dek_nonce bytea not null,
  created_at timestamptz not null,
  unique (org_id, name)
);

create table deployments (
  id uuid primary key,
  org_id uuid not null references organizations(id),
  credential_id uuid not null references provider_credentials(id),
  provider_model text not null,
  capability text not null,
  enabled boolean not null default true,
  created_at timestamptz not null
);

create table route_policies (
  id uuid primary key,
  project_id uuid not null references projects(id),
  public_model text not null,
  capability text not null,
  strategy text not null check (strategy in ('priority', 'weighted')),
  max_attempts int not null default 3 check (max_attempts between 1 and 3),
  per_try_timeout_ms int not null default 30000,
  total_timeout_ms int not null default 600000,
  unique (project_id, public_model)
);

create table route_policy_targets (
  policy_id uuid not null references route_policies(id) on delete cascade,
  position int not null check (position between 0 and 7),
  deployment_id uuid not null references deployments(id),
  weight int not null default 1 check (weight between 0 and 1000),
  primary key (policy_id, position)
);

create table budget_policies (
  id uuid primary key,
  scope_type text not null check (scope_type in ('org', 'team', 'project', 'key')),
  scope_id text not null,
  period text not null check (period in ('day', 'month')),
  amount_micro_usd bigint not null check (amount_micro_usd >= 0),
  unique (scope_type, scope_id, period)
);

create table rate_limit_policies (
  id uuid primary key,
  scope_type text not null check (scope_type in ('org', 'team', 'project', 'key')),
  scope_id text not null,
  rpm int check (rpm is null or rpm > 0),
  tpm int check (tpm is null or tpm > 0),
  max_concurrent int check (max_concurrent is null or max_concurrent > 0),
  unique (scope_type, scope_id)
);

create table price_table (
  id uuid primary key,
  provider text not null,
  provider_model text not null,
  capability text not null,
  currency text not null default 'USD',
  input_micro_usd_per_mtok bigint,
  output_micro_usd_per_mtok bigint,
  cache_read_micro_usd_per_mtok bigint,
  cache_write_micro_usd_per_mtok bigint,
  effective_from date not null,
  source text not null check (source in ('seed', 'operator')),
  unique (provider, provider_model, capability, effective_from)
);

create table audit_events (
  id uuid primary key,
  org_id uuid not null,
  actor_user_id uuid,
  action text not null,
  target_type text not null,
  target_id text,
  metadata jsonb not null default '{}',
  ip inet,
  created_at timestamptz not null
);
create index audit_events_org_created_idx on audit_events (org_id, created_at desc);
"""

DOWNGRADE_TABLES = [
    "audit_events",
    "price_table",
    "rate_limit_policies",
    "budget_policies",
    "route_policy_targets",
    "route_policies",
    "deployments",
    "provider_credentials",
    "admin_keys",
    "virtual_keys",
    "invitations",
    "snapshot_state",
    "projects",
    "team_memberships",
    "teams",
    "org_memberships",
    "sessions",
    "users",
    "organizations",
]


def _statements(sql: str) -> list[str]:
    return [part.strip() for part in sql.split(";") if part.strip()]


def upgrade() -> None:
    for statement in _statements(UPGRADE_SQL):
        op.execute(statement)


def downgrade() -> None:
    for name in DOWNGRADE_TABLES:
        op.execute(f"drop table if exists {name}")
