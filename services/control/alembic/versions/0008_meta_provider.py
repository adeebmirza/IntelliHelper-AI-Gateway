"""Allow the Meta Model API as a provider credential."""

from alembic import op

revision = "0008"
down_revision = "0007"
branch_labels = None
depends_on = None

_PROVIDERS = (
    "'openai', 'anthropic', 'openai_compatible', 'anthropic_compatible', "
    "'google_ai_studio', 'vertex_ai', 'bedrock', 'bedrock_mantle', 'meta', 'search'"
)
_PREVIOUS = (
    "'openai', 'anthropic', 'openai_compatible', 'anthropic_compatible', "
    "'google_ai_studio', 'vertex_ai', 'bedrock', 'bedrock_mantle', 'search'"
)


def upgrade() -> None:
    op.execute(
        "alter table provider_credentials drop constraint if exists "
        "provider_credentials_provider_check"
    )
    op.execute(
        "alter table provider_credentials add constraint provider_credentials_provider_check "
        f"check (provider in ({_PROVIDERS}))"
    )


def downgrade() -> None:
    op.execute("delete from provider_credentials where provider = 'meta'")
    op.execute(
        "alter table provider_credentials drop constraint if exists "
        "provider_credentials_provider_check"
    )
    op.execute(
        "alter table provider_credentials add constraint provider_credentials_provider_check "
        f"check (provider in ({_PREVIOUS}))"
    )
