"""Process settings. `repr` omits URLs and tokens."""

import os
from pathlib import Path


class Settings:
    __slots__ = (
        "allow_insecure_upstream",
        "bootstrap_admin_email",
        "bootstrap_org_name",
        "bootstrap_password_path",
        "bootstrap_team_name",
        "compiler_enabled",
        "console_dist",
        "database_url",
        "dev_insecure_cookies",
        "internal_token",
        "master_key_file",
        "master_key_next",
        "oidc_redirect_url",
        "prices_seed",
        "quiet_period_s",
        "redis_tls_insecure",
        "redis_url",
        "snapshot_path",
        "snapshot_schema",
    )

    def __init__(
        self,
        *,
        database_url: str | None = None,
        redis_url: str | None = None,
        redis_tls_insecure: bool = False,
        master_key_file: str | None = None,
        master_key_next: str | None = None,
        bootstrap_admin_email: str | None = None,
        bootstrap_password_path: str | Path = "/var/lib/ih/bootstrap-password",
        bootstrap_org_name: str = "Primary",
        bootstrap_team_name: str = "general",
        allow_insecure_upstream: bool = False,
        dev_insecure_cookies: bool = False,
        internal_token: str | None = None,
        oidc_redirect_url: str | None = None,
        prices_seed: str | Path | None = None,
        snapshot_path: str | Path | None = None,
        snapshot_schema: str | Path | None = None,
        console_dist: str | Path | None = None,
        compiler_enabled: bool = True,
        quiet_period_s: float = 0.2,
    ) -> None:
        self.database_url = database_url
        self.redis_url = redis_url
        self.redis_tls_insecure = redis_tls_insecure
        self.master_key_file = master_key_file
        self.master_key_next = master_key_next
        self.bootstrap_admin_email = bootstrap_admin_email
        self.bootstrap_password_path = Path(bootstrap_password_path)
        self.bootstrap_org_name = bootstrap_org_name
        self.bootstrap_team_name = bootstrap_team_name
        self.allow_insecure_upstream = allow_insecure_upstream
        self.dev_insecure_cookies = dev_insecure_cookies
        self.internal_token = internal_token
        self.oidc_redirect_url = oidc_redirect_url
        self.prices_seed = Path(prices_seed) if prices_seed else default_prices_seed()
        self.snapshot_path = Path(snapshot_path) if snapshot_path else None
        self.snapshot_schema = (
            Path(snapshot_schema) if snapshot_schema else default_snapshot_schema()
        )
        self.console_dist = Path(console_dist) if console_dist else None
        self.compiler_enabled = compiler_enabled
        self.quiet_period_s = quiet_period_s

    def __repr__(self) -> str:
        return "Settings([redacted])"


def _env_flag(name: str) -> bool:
    return os.environ.get(name, "").strip() in {"1", "true", "TRUE", "yes"}


def default_prices_seed() -> Path:
    env = os.environ.get("IH_PRICES_SEED")
    if env:
        return Path(env)
    here = Path(__file__).resolve()
    candidates = [
        here.parents[3] / "deploy" / "prices.seed.json",
        here.parents[2] / "deploy" / "prices.seed.json",
        Path("/src/deploy/prices.seed.json"),
    ]
    for path in candidates:
        if path.is_file():
            return path
    return candidates[0]


def default_snapshot_schema() -> Path:
    env = os.environ.get("IH_SNAPSHOT_SCHEMA")
    if env:
        return Path(env)
    here = Path(__file__).resolve()
    candidates = [
        here.parents[3] / "contracts" / "snapshot.schema.json",
        here.parents[2] / "contracts" / "snapshot.schema.json",
        Path("/src/contracts/snapshot.schema.json"),
    ]
    for path in candidates:
        if path.is_file():
            return path
    return candidates[0]


def settings_from_env() -> Settings:
    return Settings(
        database_url=os.environ.get("IH_DATABASE_URL"),
        redis_url=os.environ.get("IH_REDIS_URL"),
        redis_tls_insecure=_env_flag("IH_REDIS_TLS_INSECURE"),
        master_key_file=os.environ.get("IH_MASTER_KEY_FILE"),
        master_key_next=os.environ.get("IH_MASTER_KEY_NEXT"),
        bootstrap_admin_email=os.environ.get("IH_BOOTSTRAP_ADMIN_EMAIL"),
        bootstrap_password_path=os.environ.get(
            "IH_BOOTSTRAP_PASSWORD_PATH", "/var/lib/ih/bootstrap-password"
        ),
        allow_insecure_upstream=_env_flag("IH_ALLOW_INSECURE_UPSTREAM"),
        dev_insecure_cookies=_env_flag("IH_DEV_INSECURE_COOKIES"),
        internal_token=os.environ.get("IH_INTERNAL_TOKEN"),
        oidc_redirect_url=os.environ.get("IH_OIDC_REDIRECT_URL"),
        snapshot_path=os.environ.get("IH_SNAPSHOT_PATH"),
        console_dist=os.environ.get("IH_CONSOLE_DIST"),
        compiler_enabled=os.environ.get("IH_COMPILER", "1") != "0",
    )
