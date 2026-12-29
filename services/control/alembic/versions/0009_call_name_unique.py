"""One call name per organization.

Revision ID: 0009
Revises: 0008
"""

from alembic import op

revision = "0009"
down_revision = "0008"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        "create unique index if not exists deployments_org_call_name "
        "on deployments (org_id, lower(alias)) where alias is not null"
    )


def downgrade() -> None:
    op.execute("drop index if exists deployments_org_call_name")
