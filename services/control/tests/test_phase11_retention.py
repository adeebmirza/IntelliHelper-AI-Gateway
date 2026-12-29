"""Retention with a fixed clock: partitions, request ids, bodies, and the long windows."""

import uuid
from datetime import UTC, date, datetime, time, timedelta

import pytest
from sqlalchemy import text

from ih_control.usage.pipeline import apply_batch, event_row
from ih_control.usage.retention import RetentionError, apply_retention

NOW = datetime(2026, 3, 15, 12, 0, tzinfo=UTC)
ORG = uuid.UUID("00000000-0000-0000-0000-0000000000a1")
TEAM = uuid.UUID("00000000-0000-0000-0000-0000000000a2")
PROJECT = uuid.UUID("00000000-0000-0000-0000-0000000000a3")

_METADATA_INSERT = (
    "insert into request_metadata (created_at, request_id, org_id, team_id, project_id, "
    "key_id, protocol, route, status, stream, body_object_key) "
    "values (:at, :request_id, :org_id, :team_id, :project_id, :key_id, 'openai', "
    "'/v1/chat/completions', 'ok', false, :key)"
)

_ROLLUP_INSERT = (
    "insert into {table} (bucket_start, org_id, team_id, project_id, key_id, public_model, "
    "capability, requests, cancelled, errors, input_tokens, output_tokens, cache_read_tokens, "
    "cache_write_tokens, estimated_requests, latency_ms_sum, latency_ms_max) "
    "values (:at, :org, :team, :project, :key_id, 'm', 'text.chat', 1, 0, 0, 1, 1, 0, 0, 0, 1, 1)"
)


def _partition(connection, parent: str, day: date) -> str:
    name = f"{parent}_{day.strftime('%Y_%m_%d')}"
    connection.execute(
        text(
            f"create table if not exists {name} partition of {parent} "
            f"for values from ('{day.isoformat()}') to "
            f"('{(day + timedelta(days=1)).isoformat()}')"
        )
    )
    return name


def _exists(connection, name: str) -> bool:
    found = connection.execute(text("select to_regclass(:name)"), {"name": name}).scalar()
    return found is not None


def _event(when: datetime, request_id: uuid.UUID) -> dict:
    return event_row(
        when=when,
        org_id=ORG,
        team_id=TEAM,
        project_id=PROJECT,
        key_id=b"k" * 16,
        request_id=request_id,
        public_model="fixture-model",
        input_tokens=5,
    )


def test_an_expired_partition_is_dropped_and_a_live_one_is_kept(stack) -> None:
    _, runtime, _ = stack
    expired = NOW.date() - timedelta(days=8)
    live = NOW.date() - timedelta(days=7)
    with runtime.engine.begin() as connection:
        expired_name = _partition(connection, "usage_events", expired)
        live_name = _partition(connection, "usage_events", live)
        apply_batch(
            connection,
            [
                _event(datetime.combine(expired, time(12), tzinfo=UTC), uuid.uuid4()),
                _event(datetime.combine(live, time(12), tzinfo=UTC), uuid.uuid4()),
            ],
        )
        report = apply_retention(connection, NOW)
        gone = not _exists(connection, expired_name)
        kept = _exists(connection, live_name)
        rows = connection.execute(text("select count(*) from usage_events")).scalar()
    assert gone, report
    assert kept
    assert rows == 1
    assert expired_name in report["partitions"]


def test_request_ids_older_than_the_window_are_deleted(stack) -> None:
    _, runtime, _ = stack
    old, edge, fresh = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    with runtime.engine.begin() as connection:
        connection.execute(
            text("insert into usage_request_ids (request_id, created_at) values (:id, :at)"),
            [
                {"id": old, "at": NOW - timedelta(days=8)},
                {"id": edge, "at": NOW - timedelta(days=7) + timedelta(minutes=1)},
                {"id": fresh, "at": NOW},
            ],
        )
        report = apply_retention(connection, NOW)
        left = set(connection.execute(text("select request_id from usage_request_ids")).scalars())
    assert report["rows"]["usage_request_ids"] == 1
    assert left == {edge, fresh}


def test_a_body_object_is_deleted_before_its_partition(stack) -> None:
    _, runtime, _ = stack
    expired = NOW.date() - timedelta(days=8)
    order: list[tuple[str, bool]] = []
    with runtime.engine.begin() as connection:
        name = _partition(connection, "request_metadata", expired)
        connection.execute(
            text(_METADATA_INSERT),
            {
                "at": datetime.combine(expired, time(12), tzinfo=UTC),
                "request_id": uuid.uuid4(),
                "org_id": ORG,
                "team_id": TEAM,
                "project_id": PROJECT,
                "key_id": b"k" * 16,
                "key": "bodies/org/20260307/request.sealed",
            },
        )

        def delete_object(key: str) -> None:
            order.append((key, _exists(connection, name)))

        report = apply_retention(connection, NOW, delete_object=delete_object)
        gone = not _exists(connection, name)
    assert order == [("bodies/org/20260307/request.sealed", True)]
    assert report["objects"] == 1
    assert gone


def test_bodies_without_an_object_store_block_the_drop(stack) -> None:
    _, runtime, _ = stack
    expired = NOW.date() - timedelta(days=8)
    with runtime.engine.begin() as connection:
        name = _partition(connection, "request_metadata", expired)
        connection.execute(
            text(_METADATA_INSERT),
            {
                "at": datetime.combine(expired, time(12), tzinfo=UTC),
                "request_id": uuid.uuid4(),
                "org_id": ORG,
                "team_id": TEAM,
                "project_id": PROJECT,
                "key_id": b"k" * 16,
                "key": "bodies/left/behind.sealed",
            },
        )
        with pytest.raises(RetentionError):
            apply_retention(connection, NOW)
        still_there = _exists(connection, name)
    assert still_there


def test_the_long_windows_and_sessions(stack) -> None:
    _, runtime, _ = stack
    with runtime.engine.begin() as connection:
        user_id = connection.execute(text("select id from users limit 1")).scalar()
        connection.execute(
            text(_ROLLUP_INSERT.format(table="usage_rollups")),
            [
                {
                    "at": NOW - timedelta(days=91),
                    "org": ORG,
                    "team": TEAM,
                    "project": PROJECT,
                    "key_id": b"k" * 16,
                },
                {
                    "at": NOW - timedelta(days=89),
                    "org": ORG,
                    "team": TEAM,
                    "project": PROJECT,
                    "key_id": b"k" * 16,
                },
            ],
        )
        connection.execute(
            text(_ROLLUP_INSERT.format(table="usage_rollups_daily")),
            [
                {
                    "at": (NOW - timedelta(days=401)).date(),
                    "org": ORG,
                    "team": TEAM,
                    "project": PROJECT,
                    "key_id": b"k" * 16,
                },
                {
                    "at": (NOW - timedelta(days=399)).date(),
                    "org": ORG,
                    "team": TEAM,
                    "project": PROJECT,
                    "key_id": b"k" * 16,
                },
            ],
        )
        connection.execute(
            text(
                "insert into audit_events (id, org_id, action, target_type, created_at) "
                "values (:id, :org, 'org.update', 'organization', :at)"
            ),
            [
                {"id": uuid.uuid4(), "org": ORG, "at": NOW - timedelta(days=401)},
                {"id": uuid.uuid4(), "org": ORG, "at": NOW - timedelta(days=399)},
            ],
        )
        connection.execute(
            text(
                "insert into sessions (id, user_id, token_hash, csrf_token, last_seen_at, "
                "absolute_expires_at, created_at) values "
                "(:id, :user_id, :hash, 'csrf', :seen, :absolute, :created)"
            ),
            [
                {
                    "id": uuid.uuid4(),
                    "user_id": user_id,
                    "hash": b"i" * 32,
                    "seen": NOW - timedelta(hours=13),
                    "absolute": NOW + timedelta(days=1),
                    "created": NOW - timedelta(days=1),
                },
                {
                    "id": uuid.uuid4(),
                    "user_id": user_id,
                    "hash": b"j" * 32,
                    "seen": NOW - timedelta(hours=1),
                    "absolute": NOW - timedelta(minutes=1),
                    "created": NOW - timedelta(days=2),
                },
                {
                    "id": uuid.uuid4(),
                    "user_id": user_id,
                    "hash": b"l" * 32,
                    "seen": NOW - timedelta(hours=1),
                    "absolute": NOW + timedelta(days=1),
                    "created": NOW - timedelta(days=1),
                },
            ],
        )
        report = apply_retention(connection, NOW)
        stale = connection.execute(
            text(
                "select (select count(*) from usage_rollups where bucket_start < :minute), "
                "(select count(*) from usage_rollups_daily where bucket_start < :day), "
                "(select count(*) from audit_events where created_at < :audit), "
                "(select count(*) from sessions where last_seen_at < :idle "
                "or absolute_expires_at < :now)"
            ),
            {
                "minute": NOW - timedelta(days=90),
                "day": (NOW - timedelta(days=400)).date(),
                "audit": NOW - timedelta(days=400),
                "idle": NOW - timedelta(hours=12),
                "now": NOW,
            },
        ).one()
    assert report["rows"] == {
        "usage_request_ids": 0,
        "usage_rollups": 1,
        "usage_rollups_daily": 1,
        "audit_events": 1,
        "sessions": 2,
    }
    assert tuple(stale) == (0, 0, 0, 0)


def test_a_naive_clock_is_refused(stack) -> None:
    _, runtime, _ = stack
    with runtime.engine.begin() as connection, pytest.raises(RetentionError):
        apply_retention(connection, datetime(2026, 3, 15, 12, 0))


def test_retention_failure_keeps_committed_rollups(stack) -> None:
    _, runtime, _ = stack
    from ih_control.usage.maintenance import run_usage_cycle

    bucket = NOW - timedelta(hours=3)
    expired = NOW.date() - timedelta(days=8)
    db = runtime.sessions()
    try:
        db.execute(
            text(_ROLLUP_INSERT.format(table="usage_rollups")),
            {
                "at": bucket,
                "org": ORG,
                "team": TEAM,
                "project": PROJECT,
                "key_id": b"k" * 16,
            },
        )
        name = _partition(db.connection(), "request_metadata", expired)
        db.execute(
            text(_METADATA_INSERT),
            {
                "at": datetime.combine(expired, time(12), tzinfo=UTC),
                "request_id": uuid.uuid4(),
                "org_id": ORG,
                "team_id": TEAM,
                "project_id": PROJECT,
                "key_id": b"k" * 16,
                "key": "bodies/left/behind.sealed",
            },
        )
        err = run_usage_cycle(db, NOW, None)
        assert isinstance(err, RetentionError)
        left = db.execute(
            text("select count(*) from usage_rollups where bucket_start = :at"),
            {"at": bucket},
        ).scalar()
        assert left == 1
        assert _exists(db.connection(), name)
    finally:
        db.close()
