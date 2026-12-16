"""Argon2id for passwords. Virtual-key secrets stay SHA-256."""

from argon2 import PasswordHasher
from argon2.exceptions import VerifyMismatchError

# m=19456 KiB, t=2, p=1. Low-entropy passwords only; not used on the data plane.
HASHER = PasswordHasher(time_cost=2, memory_cost=19456, parallelism=1)

MIN_PASSWORD_LENGTH = 12


def hash_password(password: str) -> str:
    return HASHER.hash(password)


_DUMMY: str | None = None


def verify_password(password_hash: str, password: str) -> bool:
    try:
        return bool(HASHER.verify(password_hash, password))
    except VerifyMismatchError:
        return False
    except Exception:
        return False


def verify_dummy(password: str) -> None:
    global _DUMMY
    if _DUMMY is None:
        _DUMMY = HASHER.hash("dummy-password-not-a-user")
    verify_password(_DUMMY, password)
