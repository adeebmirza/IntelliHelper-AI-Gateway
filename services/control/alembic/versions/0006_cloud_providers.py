"""Google AI Studio, Vertex AI, Amazon Bedrock, and Bedrock Mantle."""

from alembic import op

revision = "0006"
down_revision = "0005"
branch_labels = None
depends_on = None

_PROVIDERS = (
    "'openai', 'anthropic', 'openai_compatible', 'anthropic_compatible', "
    "'google_ai_studio', 'vertex_ai', 'bedrock', 'bedrock_mantle'"
)
_PREVIOUS = "'openai', 'anthropic', 'openai_compatible', 'anthropic_compatible'"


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
    op.execute(
        "alter table provider_credentials drop constraint if exists "
        "provider_credentials_provider_check"
    )
    op.execute(
        "alter table provider_credentials add constraint provider_credentials_provider_check "
        f"check (provider in ({_PREVIOUS}))"
    )
