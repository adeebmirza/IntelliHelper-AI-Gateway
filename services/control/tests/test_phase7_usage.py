"""Usage apply, rollup replacement, and the usage query."""

import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import text

from ih_control.usage.partitions import ensure_partitions
from ih_control.usage.pipeline import PartitionMissing, apply_batch, event_row
from ih_control.usage.rollup import materialize_day, replace_open_windows


def _ids(stack):
    client, runtime, password = stack
    from tests.test_phase5_rbac import _call, _ready

    csrf = _ready(client, password)
    me = client.get("/api/v1/me").json()
    org_id = me["org_memberships"][0]["org_id"]
    team_id = client.get(f"/api/v1/orgs/{org_id}/teams").json()[0]["id"]
    project = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/teams/{team_id}/projects",
        json={"name": "Usage", "slug": "usage", "environment": "development"},
    ).json()
    return client, runtime, csrf, uuid.UUID(org_id), uuid.UUID(team_id), uuid.UUID(project["id"])


def test_a_second_copy_does_not_change_the_rollup(stack) -> None:
    _, runtime, _, org_id, team_id, project_id = _ids(stack)
    now = datetime.now(UTC)
    row = event_row(
        when=now,
        org_id=org_id,
        team_id=team_id,
        project_id=project_id,
        key_id=b"k" * 16,
        request_id=uuid.uuid4(),
        public_model="fixture-model",
        input_tokens=7,
        output_tokens=2,
        cost_micro_usd=11,
    )
    with runtime.engine.begin() as connection:
        ensure_partitions(connection, now.date())
        assert apply_batch(connection, [row]) == 1
        assert apply_batch(connection, [row]) == 0
        total = connection.execute(
            text("select input_tokens, requests, cost_micro_usd from usage_rollups")
        ).one()
    assert total.input_tokens == 7
    assert total.requests == 1
    assert total.cost_micro_usd == 11


def test_replace_windows_does_not_add_a_second_time(stack) -> None:
    _, runtime, _, org_id, team_id, project_id = _ids(stack)
    now = datetime.now(UTC).replace(second=0, microsecond=0)
    with runtime.engine.begin() as connection:
        ensure_partitions(connection, now.date())
        apply_batch(
            connection,
            [
                event_row(
                    when=now,
                    org_id=org_id,
                    team_id=team_id,
                    project_id=project_id,
                    key_id=b"k" * 16,
                    request_id=uuid.uuid4(),
                    public_model="fixture-model",
                    input_tokens=4,
                ),
                event_row(
                    when=now,
                    org_id=org_id,
                    team_id=team_id,
                    project_id=project_id,
                    key_id=b"k" * 16,
                    request_id=uuid.uuid4(),
                    public_model="fixture-model",
                    input_tokens=5,
                ),
            ],
        )
        replace_open_windows(connection, now)
        replace_open_windows(connection, now)
        total = connection.execute(
            text("select coalesce(sum(input_tokens), 0) from usage_rollups")
        ).scalar()
        materialize_day(connection, now.date())
        daily = connection.execute(
            text("select coalesce(sum(input_tokens), 0) from usage_rollups_daily")
        ).scalar()
    assert total == 9
    assert daily == 9


def test_a_missing_partition_is_not_created_by_the_apply(stack) -> None:
    _, runtime, _, org_id, team_id, project_id = _ids(stack)
    tomorrow = datetime.now(UTC) + timedelta(days=1)
    with runtime.engine.begin() as connection:
        # Partition bounds are read in the session timezone, so the day that
        # holds this row is not the row's UTC date.
        day = connection.execute(
            text("select cast(date_trunc('day', cast(:when as timestamptz)) as date)"),
            {"when": tomorrow},
        ).scalar()
        name = f"usage_events_{day.strftime('%Y_%m_%d')}"
        ensure_partitions(connection, day)
        connection.execute(text(f"drop table {name}"))
        nested = connection.begin_nested()
        try:
            apply_batch(
                connection,
                [
                    event_row(
                        when=tomorrow,
                        org_id=org_id,
                        team_id=team_id,
                        project_id=project_id,
                        key_id=b"k" * 16,
                        request_id=uuid.uuid4(),
                        public_model="fixture-model",
                        input_tokens=1,
                    )
                ],
            )
        except PartitionMissing:
            nested.rollback()
            missing = True
        else:
            missing = False
        still_gone = (
            connection.execute(text("select to_regclass(:name)"), {"name": name}).scalar() is None
        )
    assert missing
    assert still_gone


def test_billing_omits_request_ids_and_another_project_is_forbidden(stack) -> None:
    client, runtime, csrf, org_id, team_id, project_id = _ids(stack)
    from tests.test_phase5_rbac import _call, _login

    other = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/orgs/{org_id}/teams",
        json={"name": "Elsewhere", "slug": "elsewhere"},
    ).json()
    other_project = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/teams/{other['id']}/projects",
        json={"name": "Elsewhere", "slug": "elsewhere", "environment": "development"},
    ).json()
    invited = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/orgs/{org_id}/invitations",
        json={
            "email": "dev@example.com",
            "org_role": "member",
            "team_id": str(team_id),
            "team_role": "developer",
        },
    ).json()
    accepted = client.post(
        f"/api/v1/invitations/{invited['id']}/accept",
        json={"token": invited["token"], "name": "Dev", "password": "developer-password"},
    )
    assert accepted.status_code == 200, accepted.text
    billing = _call(
        client,
        csrf,
        "POST",
        f"/api/v1/orgs/{org_id}/invitations",
        json={"email": "bill@example.com", "org_role": "billing"},
    ).json()
    accepted = client.post(
        f"/api/v1/invitations/{billing['id']}/accept",
        json={"token": billing["token"], "name": "Bill", "password": "billing-password-1"},
    )
    assert accepted.status_code == 200, accepted.text
    request_id = uuid.uuid4()
    now = datetime.now(UTC)
    with runtime.engine.begin() as connection:
        ensure_partitions(connection, now.date())
        apply_batch(
            connection,
            [
                event_row(
                    when=now,
                    org_id=org_id,
                    team_id=team_id,
                    project_id=project_id,
                    key_id=b"k" * 16,
                    request_id=request_id,
                    public_model="fixture-model",
                    input_tokens=3,
                    cost_micro_usd=8,
                )
            ],
        )
    dev = client.__class__(client.app)
    _login(dev, "dev@example.com", "developer-password")
    denied = dev.get(f"/api/v1/orgs/{org_id}/usage", params={"project_id": other_project["id"]})
    assert denied.status_code == 403
    bill = client.__class__(client.app)
    _login(bill, "bill@example.com", "billing-password-1")
    body = bill.get(f"/api/v1/orgs/{org_id}/usage").json()
    assert body["rows"][0]["cost_micro_usd"] == 8
    assert body["rows"][0]["input_tokens"] == 3
    assert "request_id" not in bill.get(f"/api/v1/orgs/{org_id}/usage").text
    owner = client.get(f"/api/v1/orgs/{org_id}/usage").json()
    assert str(request_id) in owner["request_ids"]


def test_a_late_event_adds_to_rollup_metrics(stack) -> None:
    _, runtime, _, org_id, team_id, project_id = _ids(stack)
    when = datetime.now(UTC).replace(second=0, microsecond=0) - timedelta(hours=3)
    with runtime.engine.begin() as connection:
        ensure_partitions(connection, when.date())
        apply_batch(
            connection,
            [
                event_row(
                    when=when,
                    org_id=org_id,
                    team_id=team_id,
                    project_id=project_id,
                    key_id=b"k" * 16,
                    request_id=uuid.uuid4(),
                    public_model="fixture-model",
                    input_tokens=4,
                    output_tokens=1,
                )
            ],
        )
        apply_batch(
            connection,
            [
                event_row(
                    when=when,
                    org_id=org_id,
                    team_id=team_id,
                    project_id=project_id,
                    key_id=b"k" * 16,
                    request_id=uuid.uuid4(),
                    public_model="fixture-model",
                    input_tokens=5,
                    output_tokens=2,
                )
            ],
        )
        row = connection.execute(
            text("select input_tokens, output_tokens, metrics from usage_rollups")
        ).one()
    assert (row.input_tokens, row.output_tokens) == (9, 3)
    assert row.metrics["input_tokens"] == 9
    assert row.metrics["output_tokens"] == 3
    assert row.metrics["images"] == 0


def test_a_later_priced_batch_keeps_the_unpriced_count(stack) -> None:
    _, runtime, _, org_id, team_id, project_id = _ids(stack)
    now = datetime.now(UTC).replace(second=0, microsecond=0)
    unpriced = event_row(
        when=now,
        org_id=org_id,
        team_id=team_id,
        project_id=project_id,
        key_id=b"k" * 16,
        request_id=uuid.uuid4(),
        public_model="fixture-model",
        input_tokens=3,
        cost_micro_usd=None,
    )
    unpriced["metrics"]["cache_in_input"] = False
    priced = event_row(
        when=now,
        org_id=org_id,
        team_id=team_id,
        project_id=project_id,
        key_id=b"k" * 16,
        request_id=uuid.uuid4(),
        public_model="fixture-model",
        input_tokens=4,
        cost_micro_usd=11,
    )
    priced["metrics"]["cache_in_input"] = True
    with runtime.engine.begin() as connection:
        ensure_partitions(connection, now.date())
        assert apply_batch(connection, [unpriced]) == 1
        assert apply_batch(connection, [priced]) == 1
        row = connection.execute(
            text("select requests, cost_micro_usd, metrics from usage_rollups")
        ).one()
    assert row.requests == 2
    assert row.cost_micro_usd == 11
    assert row.metrics["unpriced_requests"] == 1
    assert row.metrics["cache_beside_requests"] == 1
    assert row.metrics["cache_in_input_requests"] == 1
