"""Postgres and Redis fixtures for the Phase 5 control plane."""

import base64
import os

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text

from ih_control.bootstrap import bootstrap_owner
from ih_control.db.migrate import upgrade
from ih_control.main import create_app
from ih_control.runtime import open_runtime
from ih_control.settings import Settings
from ih_control.ssrf import SsrfError

_TRUNCATE = """
truncate table
  request_metadata,
  usage_events,
  usage_events_staging,
  usage_request_ids,
  usage_rollups,
  usage_rollups_daily,
  audit_events,
  price_table,
  rate_limit_policies,
  budget_policies,
  route_policy_targets,
  route_policies,
  deployments,
  provider_credentials,
  admin_keys,
  virtual_keys,
  invitations,
  identity_providers,
  projects,
  team_memberships,
  teams,
  sessions,
  org_memberships,
  users,
  organizations,
  snapshot_state
restart identity cascade
"""


def resolve(host: str, _port: int) -> list[str]:
    mapping = {
        "example.com": ["203.0.113.10"],
        "generativelanguage.googleapis.com": ["203.0.113.20"],
        "aiplatform.googleapis.com": ["203.0.113.21"],
        "us-central1-aiplatform.googleapis.com": ["203.0.113.22"],
        "bedrock-runtime.us-east-1.amazonaws.com": ["203.0.113.23"],
        "bedrock-mantle.us-east-1.api.aws": ["203.0.113.24"],
        "bedrock-mantle.eu-west-1.api.aws": ["203.0.113.25"],
        "evil.example": ["10.0.0.1"],
        "mapped.example": ["::ffff:169.254.169.254"],
        "localhost": ["127.0.0.1"],
    }
    if host not in mapping:
        raise SsrfError("dns")
    return mapping[host]


@pytest.fixture(scope="session")
def runtime(tmp_path_factory):
    url = os.environ.get(
        "IH_TEST_DATABASE_URL",
        "postgresql+psycopg://adeebmirza@127.0.0.1:5432/ih_test",
    )
    redis_url = os.environ.get("IH_TEST_REDIS_URL", "redis://127.0.0.1:6380/15")
    required = "IH_TEST_DATABASE_URL" in os.environ
    try:
        probe = create_engine(url)
        with probe.connect() as conn:
            conn.execute(text("select 1"))
        probe.dispose()
    except Exception as err:
        if required:
            pytest.fail(f"postgres required but unavailable: {err}")
        pytest.skip(f"postgres unavailable: {err}")
    root = tmp_path_factory.mktemp("ih-control")
    key_path = root / "master.key"
    key_path.write_text(base64.b64encode(b"k" * 32).decode("ascii") + "\n", encoding="utf-8")
    key_path.chmod(0o600)
    settings = Settings(
        database_url=url,
        redis_url=redis_url,
        master_key_file=str(key_path),
        bootstrap_admin_email="owner@example.com",
        bootstrap_password_path=root / "bootstrap-password",
        dev_insecure_cookies=True,
        internal_token="i" * 32,
        compiler_enabled=False,
        quiet_period_s=0,
    )
    upgrade(url)
    opened = open_runtime(settings)
    opened.resolve = resolve
    if opened.compiler is not None:
        opened.compiler.resolve = resolve
    yield opened
    opened.engine.dispose()


@pytest.fixture
def stack(runtime):
    with runtime.engine.begin() as conn:
        conn.execute(text(_TRUNCATE))
        conn.execute(
            text(
                "insert into snapshot_state (id, desired_revision, published_revision) "
                "values (1, 0, 0)"
            )
        )
    runtime.redis.flushdb()
    db = runtime.sessions()
    try:
        bootstrap_owner(db, runtime.settings)
    finally:
        db.close()
    app = create_app(runtime)
    client = TestClient(app)
    password = runtime.settings.bootstrap_password_path.read_text(encoding="utf-8").strip()
    yield client, runtime, password
    client.close()
