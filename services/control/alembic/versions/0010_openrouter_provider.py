"""Allow OpenRouter as a provider credential."""

from alembic import op

revision = "0010"
down_revision = "0009"
branch_labels = None
depends_on = None

_PROVIDERS = (
    "'openai', 'anthropic', 'openai_compatible', 'anthropic_compatible', "
    "'google_ai_studio', 'vertex_ai', 'bedrock', 'bedrock_mantle', 'meta', "
    "'openrouter', 'search'"
)
_PREVIOUS = (
    "'openai', 'anthropic', 'openai_compatible', 'anthropic_compatible', "
    "'google_ai_studio', 'vertex_ai', 'bedrock', 'bedrock_mantle', 'meta', 'search'"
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
    # Targets reference deployments, and deployments reference the credential.
    openrouter_deployments = (
        "select deployments.id from deployments "
        "join provider_credentials on provider_credentials.id = deployments.credential_id "
        "where provider_credentials.provider = 'openrouter'"
    )
    op.execute(
        "delete from route_policies where id in ("
        "select policy_id from route_policy_targets "
        f"where deployment_id in ({openrouter_deployments})) "
        "and not exists ("
        "select 1 from route_policy_targets leftover "
        "where leftover.policy_id = route_policies.id "
        f"and leftover.deployment_id not in ({openrouter_deployments}))"
    )
    op.execute(
        "delete from route_policy_targets "
        f"where deployment_id in ({openrouter_deployments})"
    )
    op.execute(
        "delete from deployments where credential_id in ("
        "select id from provider_credentials where provider = 'openrouter')"
    )
    op.execute("delete from provider_credentials where provider = 'openrouter'")
    op.execute(
        "alter table provider_credentials drop constraint if exists "
        "provider_credentials_provider_check"
    )
    op.execute(
        "alter table provider_credentials add constraint provider_credentials_provider_check "
        f"check (provider in ({_PREVIOUS}))"
    )
