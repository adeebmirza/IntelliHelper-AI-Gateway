"""Retention. One job, one clock, one transaction.

`now` is a parameter so a test can run the job against a fixed clock instead of
waiting seven days. A daily partition is dropped only once its whole range is
older than the window, so a partially expired day is kept rather than cut in
half. Bodies go first: a row's object is deleted before the partition that
holds the row, because a dropped row with a live object is a leak and the
reverse is only a stale reference.
"""

import re
from collections.abc import Callable
from datetime import date, datetime, timedelta

from sqlalchemy import text
from sqlalchemy.engine import Connection

EVENT_DAYS = 7
REQUEST_ID_DAYS = 7
METADATA_DAYS = 7
MINUTE_ROLLUP_DAYS = 90
DAILY_ROLLUP_DAYS = 400
AUDIT_DAYS = 400
SESSION_IDLE_HOURS = 12
SESSION_ABSOLUTE_DAYS = 7

_PARTITION = re.compile(r"^(usage_events|request_metadata)_(\d{4})_(\d{2})_(\d{2})$")


class RetentionError(Exception):
    pass


def _partitions(connection: Connection, parent: str) -> list[tuple[str, date]]:
    names = connection.execute(
        text(
            """
            select child.relname
            from pg_inherits
            join pg_class child on child.oid = pg_inherits.inhrelid
            join pg_class parent on parent.oid = pg_inherits.inhparent
            join pg_namespace space on space.oid = parent.relnamespace
            where parent.relname = :parent and space.nspname = current_schema()
            """
        ),
        {"parent": parent},
    ).scalars()
    found: list[tuple[str, date]] = []
    for name in names:
        match = _PARTITION.match(name)
        if match is None or match.group(1) != parent:
            continue
        try:
            day = date(int(match.group(2)), int(match.group(3)), int(match.group(4)))
        except ValueError:
            continue
        found.append((name, day))
    return sorted(found, key=lambda item: item[1])


def _expired(connection: Connection, parent: str, cutoff: datetime) -> list[tuple[str, date]]:
    return [
        (name, day)
        for name, day in _partitions(connection, parent)
        if datetime.combine(day + timedelta(days=1), datetime.min.time(), cutoff.tzinfo) <= cutoff
    ]


def apply_retention(
    connection: Connection,
    now: datetime,
    *,
    delete_object: Callable[[str], None] | None = None,
) -> dict:
    """Enforce every window in the retention table as of `now`."""
    if now.tzinfo is None:
        raise RetentionError("now_must_be_aware")
    event_cutoff = now - timedelta(days=EVENT_DAYS)
    metadata_cutoff = now - timedelta(days=METADATA_DAYS)
    expired_metadata = _expired(connection, "request_metadata", metadata_cutoff)
    keys: list[str] = []
    for name, _ in expired_metadata:
        rows = connection.execute(
            text(f"select distinct body_object_key from {name} where body_object_key is not null")
        ).scalars()
        keys.extend(rows)
    if keys:
        if delete_object is None:
            raise RetentionError("object_store_not_configured")
        for key in keys:
            delete_object(key)

    report: dict = {"objects": len(keys), "partitions": [], "rows": {}}
    for name, _ in _expired(connection, "usage_events", event_cutoff):
        connection.execute(text(f"drop table if exists {name}"))
        report["partitions"].append(name)
    for name, _ in expired_metadata:
        connection.execute(text(f"drop table if exists {name}"))
        report["partitions"].append(name)

    report["rows"]["usage_request_ids"] = connection.execute(
        text("delete from usage_request_ids where created_at < :cutoff"),
        {"cutoff": now - timedelta(days=REQUEST_ID_DAYS)},
    ).rowcount
    report["rows"]["usage_rollups"] = connection.execute(
        text("delete from usage_rollups where bucket_start < :cutoff"),
        {"cutoff": now - timedelta(days=MINUTE_ROLLUP_DAYS)},
    ).rowcount
    report["rows"]["usage_rollups_daily"] = connection.execute(
        text("delete from usage_rollups_daily where bucket_start < :cutoff"),
        {"cutoff": (now - timedelta(days=DAILY_ROLLUP_DAYS)).date()},
    ).rowcount
    report["rows"]["audit_events"] = connection.execute(
        text("delete from audit_events where created_at < :cutoff"),
        {"cutoff": now - timedelta(days=AUDIT_DAYS)},
    ).rowcount
    report["rows"]["sessions"] = connection.execute(
        text(
            """
            delete from sessions
            where last_seen_at < :idle or absolute_expires_at < :now
            """
        ),
        {"idle": now - timedelta(hours=SESSION_IDLE_HOURS), "now": now},
    ).rowcount
    return report
