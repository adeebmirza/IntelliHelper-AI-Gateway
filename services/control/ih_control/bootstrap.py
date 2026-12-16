"""Create the owner once. The password is written to a mode-0600 file and not printed."""

import json
import os
import re
import secrets
from datetime import date, datetime, timezone
from pathlib import Path

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ih_control.audit import record
from ih_control.auth.passwords import hash_password
from ih_control.db.models import Organization, OrgMembership, Price, Team, User
from ih_control.ids import uuid7
from ih_control.settings import Settings

_SLUG = re.compile(r"[^a-z0-9]+")


class BootstrapError(Exception):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


def write_bootstrap_password(path: Path) -> str:
    password = secrets.token_urlsafe(24)
    path.parent.mkdir(parents=True, exist_ok=True)
    os.chmod(path.parent, 0o700)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, password.encode("utf-8") + b"\n")
    finally:
        os.close(fd)
    os.chmod(path, 0o600)
    return password


def _slug(name: str) -> str:
    slug = _SLUG.sub("-", name.strip().lower()).strip("-")
    return slug or "org"


def load_seed_prices(db: Session, path: Path) -> None:
    existing = db.scalar(select(func.count()).select_from(Price).where(Price.source == "seed"))
    if existing:
        return
    if not path.is_file():
        raise BootstrapError("seed")
    rows = json.loads(path.read_text(encoding="utf-8"))
    for row in rows:
        db.add(
            Price(
                id=uuid7(),
                provider=row["provider"],
                provider_model=row["provider_model"],
                capability=row["capability"],
                currency="USD",
                input_micro_usd_per_mtok=row["input_micro_usd_per_mtok"],
                output_micro_usd_per_mtok=row["output_micro_usd_per_mtok"],
                cache_read_micro_usd_per_mtok=row["cache_read_micro_usd_per_mtok"],
                cache_write_micro_usd_per_mtok=row["cache_write_micro_usd_per_mtok"],
                effective_from=date(1970, 1, 1),
                source="seed",
            )
        )


def bootstrap_owner(db: Session, settings: Settings) -> None:
    load_seed_prices(db, settings.prices_seed)
    if not settings.bootstrap_admin_email:
        db.commit()
        return
    email = settings.bootstrap_admin_email.strip().lower()
    existing = db.scalar(select(User).where(User.email == email))
    if existing is not None:
        db.commit()
        return
    try:
        password = write_bootstrap_password(settings.bootstrap_password_path)
    except OSError as err:
        raise BootstrapError("password_file") from err
    now = datetime.now(timezone.utc)
    user = User(
        id=uuid7(),
        email=email,
        name="Owner",
        password_hash=hash_password(password),
        must_change_password=True,
        disabled_at=None,
        created_at=now,
    )
    org = Organization(
        id=uuid7(),
        name=settings.bootstrap_org_name,
        slug=_slug(settings.bootstrap_org_name),
        request_body_retention="off",
        created_at=now,
        updated_at=now,
    )
    team = Team(
        id=uuid7(),
        org_id=org.id,
        name=settings.bootstrap_team_name,
        slug=_slug(settings.bootstrap_team_name),
        created_at=now,
    )
    db.add(user)
    db.add(org)
    db.add(team)
    # Flush before the membership. The unit of work orders new rows by class name,
    # and OrgMembership sorts ahead of Organization and User.
    db.flush()
    db.add(OrgMembership(org_id=org.id, user_id=user.id, role="owner", created_at=now))
    record(
        db,
        action="bootstrap",
        org_id=org.id,
        actor_user_id=user.id,
        target_type="organization",
        target_id=str(org.id),
        bump=True,
        immediate=False,
    )
    db.commit()
