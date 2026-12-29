"""Hourly usage maintenance.

Partition creation, the open-window rollup, and yesterday's daily row commit
before retention runs. A retention failure must not undo those writes: the
data plane inserts into the partitions this job creates.
"""

from datetime import datetime, timedelta

from sqlalchemy.orm import Session

from ih_control.usage.partitions import ensure_partitions
from ih_control.usage.retention import apply_retention
from ih_control.usage.rollup import materialize_day, replace_open_windows


def run_usage_cycle(
    db: Session,
    now: datetime,
    delete_object,
) -> Exception | None:
    """Apply the hourly writes, then retention. Retention errors are returned."""
    ensure_partitions(db.connection(), now.date())
    replace_open_windows(db.connection(), now)
    materialize_day(db.connection(), now.date() - timedelta(days=1))
    db.commit()
    try:
        apply_retention(db.connection(), now, delete_object=delete_object)
        db.commit()
    except Exception as err:
        db.rollback()
        return err
    return None
