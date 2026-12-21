"""Enterprise identity. One OIDC issuer per org, and the `sso_required` flag.

The client secret is sealed with the same envelope as a provider credential,
bound to the row id and the org.
"""

from alembic import op

revision = "0004"
down_revision = "0003"
branch_labels = None
depends_on = None

UPGRADE_SQL = """
alter table organizations add column sso_required boolean not null default false;

create table identity_providers (
  id uuid primary key,
  org_id uuid not null unique references organizations(id),
  issuer text not null,
  client_id text not null,
  scopes text not null default 'openid email profile',
  ciphertext bytea not null,
  nonce bytea not null,
  dek_wrapped bytea not null,
  dek_nonce bytea not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
)
"""

DOWNGRADE_SQL = """
drop table if exists identity_providers cascade;

alter table organizations drop column if exists sso_required
"""


def _statements(sql: str) -> list[str]:
    return [part.strip() for part in sql.split(";") if part.strip()]


def upgrade() -> None:
    for statement in _statements(UPGRADE_SQL):
        op.execute(statement)


def downgrade() -> None:
    for statement in _statements(DOWNGRADE_SQL):
        op.execute(statement)
