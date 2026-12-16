"""Daily `usage_events` and `request_metadata` partitions.

The data plane does not create these. Partitions are created here so a write
never fails for want of a partition; the control plane owns the calendar.
"""

from datetime import date, timedelta

from sqlalchemy import text
from sqlalchemy.engine import Connection

PARENTS = ("usage_events", "request_metadata")


def ensure_partitions(connection: Connection, today: date) -> None:
    for offset in range(4):
        day = today + timedelta(days=offset)
        start = day.isoformat()
        end = (day + timedelta(days=1)).isoformat()
        for parent in PARENTS:
            name = f"{parent}_{day.strftime('%Y_%m_%d')}"
            connection.execute(
                text(
                    f"create table if not exists {name} partition of {parent} "
                    f"for values from ('{start}') to ('{end}')"
                )
            )
