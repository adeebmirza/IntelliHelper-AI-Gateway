"""Process resources. Idle runtime serves health checks without a database."""

from collections.abc import Callable

from sqlalchemy import create_engine
from sqlalchemy.engine import Engine
from sqlalchemy.orm import sessionmaker

from ih_control.crypto.provider import LocalMasterKey
from ih_control.keys import MasterKey, load_master_key
from ih_control.settings import Settings
from ih_control.snapshot.leader import Compiler
from ih_control.ssrf import default_resolve


class Runtime:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.engine: Engine | None = None
        self.sessions: sessionmaker | None = None
        self.redis: object | None = None
        self.keys: LocalMasterKey | None = None
        self.resolve: Callable[[str, int], list[str]] = default_resolve
        self.compiler: Compiler | None = None

    def __repr__(self) -> str:
        return "Runtime([redacted])"


def load_keys(settings: Settings) -> LocalMasterKey:
    if not settings.master_key_file:
        raise RuntimeError("master_key")
    current = load_master_key(settings.master_key_file)
    nxt = None
    if settings.master_key_next:
        import base64
        import binascii

        try:
            raw = base64.b64decode(settings.master_key_next.strip(), validate=True)
        except (ValueError, binascii.Error) as err:
            raise RuntimeError("master_key_next") from err
        if len(raw) != 32:
            raise RuntimeError("master_key_next")
        nxt = MasterKey(raw)
    return LocalMasterKey(current, nxt)


def connect_redis(settings: Settings):
    from redis import Redis

    if not settings.redis_url:
        raise RuntimeError("redis")
    kwargs: dict = {"decode_responses": False, "socket_timeout": 2, "socket_connect_timeout": 2}
    if settings.redis_url.startswith("rediss") and settings.redis_tls_insecure:
        kwargs["ssl_cert_reqs"] = "none"
    return Redis.from_url(settings.redis_url, **kwargs)


def open_runtime(settings: Settings) -> Runtime:
    runtime = Runtime(settings)
    if not settings.database_url:
        raise RuntimeError("database")
    runtime.engine = create_engine(settings.database_url, pool_pre_ping=True)
    runtime.sessions = sessionmaker(bind=runtime.engine, expire_on_commit=False)
    runtime.redis = connect_redis(settings)
    runtime.keys = load_keys(settings)
    runtime.compiler = Compiler(
        sessions=runtime.sessions,
        redis=runtime.redis,  # type: ignore[arg-type]
        keys=runtime.keys,
        resolve=runtime.resolve,
        allow_insecure=settings.allow_insecure_upstream,
        schema_path=settings.snapshot_schema,
        snapshot_path=settings.snapshot_path,
        quiet_s=settings.quiet_period_s,
    )
    return runtime
