"""Search credentials: engine id, options, and the search provider value."""

import sqlalchemy as sa
from alembic import op

revision = "0007"
down_revision = "0006"
branch_labels = None
depends_on = None

_PROVIDERS = (
    "'openai', 'anthropic', 'openai_compatible', 'anthropic_compatible', "
    "'google_ai_studio', 'vertex_ai', 'bedrock', 'bedrock_mantle', 'search'"
)
_PREVIOUS = (
    "'openai', 'anthropic', 'openai_compatible', 'anthropic_compatible', "
    "'google_ai_studio', 'vertex_ai', 'bedrock', 'bedrock_mantle'"
)


def upgrade() -> None:
    op.add_column("provider_credentials", sa.Column("search_engine", sa.Text(), nullable=True))
    op.add_column("provider_credentials", sa.Column("search_options", sa.Text(), nullable=True))
    op.execute(
        "alter table provider_credentials drop constraint if exists "
        "provider_credentials_provider_check"
    )
    op.execute(
        "alter table provider_credentials add constraint provider_credentials_provider_check "
        f"check (provider in ({_PROVIDERS}))"
    )


def downgrade() -> None:
    op.execute("delete from provider_credentials where provider = 'search'")
    op.drop_column("provider_credentials", "search_options")
    op.drop_column("provider_credentials", "search_engine")
    op.execute(
        "alter table provider_credentials drop constraint if exists "
        "provider_credentials_provider_check"
    )
    op.execute(
        "alter table provider_credentials add constraint provider_credentials_provider_check "
        f"check (provider in ({_PREVIOUS}))"
    )
