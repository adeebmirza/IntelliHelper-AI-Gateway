"""Daily usage_events partitions. The data plane does not create these."""

from datetime import date, timedelta

from sqlalchemy import text
from sqlalchemy.engine import Connection


def ensure_partitions(connection: Connection, today: date) -> None:
    for offset in range(4):
        day = today + timedelta(days=offset)
        name = f"usage_events_{day.strftime('%Y_%m_%d')}"
        start = day.isoformat()
        end = (day + timedelta(days=1)).isoformat()
        connection.execute(
            text(
                f"create table if not exists {name} partition of usage_events "
                f"for values from ('{start}') to ('{end}')"
            )
        )
