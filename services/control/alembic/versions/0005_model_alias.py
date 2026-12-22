"""A deployment can own one call name. Apps send that name instead of the provider id."""

from alembic import op

revision = "0005"
down_revision = "0004"
branch_labels = None
depends_on = None

UPGRADE_SQL = """
alter table deployments add column alias text;

create unique index deployments_org_alias_lower
  on deployments (org_id, lower(alias))
  where alias is not null
"""

DOWNGRADE_SQL = """
drop index if exists deployments_org_alias_lower;

alter table deployments drop column if exists alias
"""


def _statements(sql: str) -> list[str]:
    return [part.strip() for part in sql.split(";") if part.strip()]


def upgrade() -> None:
    for statement in _statements(UPGRADE_SQL):
        op.execute(statement)


def downgrade() -> None:
    for statement in _statements(DOWNGRADE_SQL):
        op.execute(statement)
