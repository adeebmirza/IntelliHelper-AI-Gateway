"""A virtual key can grant more than one project."""

from alembic import op

revision = "0011"
down_revision = "0010"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        """
        create table virtual_key_projects (
            key_id bytea not null references virtual_keys (id) on delete cascade,
            project_id uuid not null references projects (id),
            position integer not null,
            primary key (key_id, project_id)
        )
        """
    )
    op.execute(
        """
        insert into virtual_key_projects (key_id, project_id, position)
        select id, project_id, 0 from virtual_keys
        """
    )
    op.execute(
        "create index virtual_key_projects_project_idx on virtual_key_projects (project_id)"
    )


def downgrade() -> None:
    op.execute("drop table virtual_key_projects")
