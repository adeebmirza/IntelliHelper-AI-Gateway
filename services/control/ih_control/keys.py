"""Master-key file loader. The key is never included in `repr` or error text."""

import base64
import binascii
import stat
from pathlib import Path


class MasterKeyError(Exception):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


class MasterKey:
    __slots__ = ("_raw",)

    def __init__(self, raw: bytes) -> None:
        self._raw = raw

    def __repr__(self) -> str:
        return "MasterKey([redacted])"

    def __str__(self) -> str:
        return "MasterKey([redacted])"

    def reveal(self) -> bytes:
        return bytes(self._raw)


def load_master_key(path: str | Path) -> MasterKey:
    file_path = Path(path)
    try:
        mode = stat.S_IMODE(file_path.stat().st_mode)
    except OSError as err:
        raise MasterKeyError("io") from err
    if mode != 0o600:
        raise MasterKeyError("mode")
    try:
        text = file_path.read_text(encoding="utf-8")
    except OSError as err:
        raise MasterKeyError("io") from err
    try:
        raw = base64.b64decode(text.strip(), validate=True)
    except (ValueError, binascii.Error):
        raise MasterKeyError("encoding") from None
    if len(raw) != 32:
        raise MasterKeyError("length")
    return MasterKey(raw)
