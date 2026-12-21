"""Process entrypoint. Public :8000 and private :8001. 8001 is not published."""

import sys
import threading

import uvicorn

from ih_control.bootstrap import BootstrapError, bootstrap_owner
from ih_control.db.migrate import upgrade
from ih_control.keys import MasterKeyError
from ih_control.main import create_app, create_private_app
from ih_control.runtime import open_runtime
from ih_control.settings import settings_from_env


def main() -> None:
    settings = settings_from_env()
    missing = [
        name
        for name, value in (
            ("IH_MASTER_KEY_FILE", settings.master_key_file),
            ("IH_DATABASE_URL", settings.database_url),
            ("IH_REDIS_URL", settings.redis_url),
            ("IH_BOOTSTRAP_ADMIN_EMAIL", settings.bootstrap_admin_email),
            ("IH_INTERNAL_TOKEN", settings.internal_token),
        )
        if not value
    ]
    if missing or settings.internal_token is None or len(settings.internal_token) < 32:
        print("control plane configuration is incomplete", file=sys.stderr)
        sys.exit(1)
    try:
        upgrade(settings.database_url or "")
        runtime = open_runtime(settings)
        db = runtime.sessions()
        try:
            bootstrap_owner(db, settings)
        finally:
            db.close()
    except (MasterKeyError, BootstrapError, RuntimeError) as err:
        print(err, file=sys.stderr)
        sys.exit(1)
    if settings.compiler_enabled and runtime.compiler is not None:
        runtime.compiler.start()
    _start_usage_jobs(runtime)
    public = create_app(runtime)
    private = create_private_app(runtime)
    thread = threading.Thread(
        target=lambda: uvicorn.run(private, host="0.0.0.0", port=8001, access_log=False),
        name="ih-control-private",
        daemon=True,
    )
    thread.start()
    uvicorn.run(public, host="0.0.0.0", port=8000, access_log=False)


def _start_usage_jobs(runtime) -> None:
    import datetime as dt

    from ih_control.usage.objects import object_deleter
    from ih_control.usage.partitions import ensure_partitions
    from ih_control.usage.retention import apply_retention
    from ih_control.usage.rollup import materialize_day, replace_open_windows

    def run() -> None:
        while True:
            now = dt.datetime.now(dt.timezone.utc)
            db = runtime.sessions()
            try:
                ensure_partitions(db.connection(), now.date())
                replace_open_windows(db.connection(), now)
                materialize_day(db.connection(), now.date() - dt.timedelta(days=1))
                apply_retention(db.connection(), now, delete_object=object_deleter())
                db.commit()
            except Exception as err:
                db.rollback()
                print(f"usage job failed: {err}", file=sys.stderr)
            finally:
                db.close()
            threading.Event().wait(3600)

    threading.Thread(target=run, name="ih-usage-hourly", daemon=True).start()


if __name__ == "__main__":
    main()
