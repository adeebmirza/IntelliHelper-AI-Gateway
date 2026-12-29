"""Virtual-key and admin-key tokens.

The grammar matches `crates/ih-core/src/keys.rs`: base32 without padding,
`ihk_live_` / `ihk_test_` for inference keys and `ihk_admin_` for control-plane keys.
"""

import base64
import binascii
import hashlib
import hmac
import os

_ALPH = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
INFERENCE_PREFIXES = ("ihk_live_", "ihk_test_")
ADMIN_PREFIX = "ihk_admin_"
DUMMY_HASH = b"\x00" * 32


def sha256(data: bytes) -> bytes:
    return hashlib.sha256(data).digest()


def equal(left: bytes, right: bytes) -> bool:
    return hmac.compare_digest(left, right)


def encode_base32(data: bytes) -> str:
    bits = 0
    nbits = 0
    out: list[str] = []
    for byte in data:
        bits = (bits << 8) | byte
        nbits += 8
        while nbits >= 5:
            nbits -= 5
            out.append(_ALPH[(bits >> nbits) & 31])
            bits &= (1 << nbits) - 1
    if nbits > 0:
        out.append(_ALPH[(bits << (5 - nbits)) & 31])
    return "".join(out)


def decode_base32(text: str) -> bytes | None:
    if not text or not text.isascii():
        return None
    bits = 0
    nbits = 0
    out = bytearray()
    for char in text:
        if "A" <= char <= "Z":
            value = ord(char) - ord("A")
        elif "a" <= char <= "z":
            value = ord(char) - ord("a")
        elif "2" <= char <= "7":
            value = ord(char) - ord("2") + 26
        else:
            return None
        bits = (bits << 5) | value
        nbits += 5
        if nbits >= 8:
            nbits -= 8
            out.append((bits >> nbits) & 0xFF)
            bits &= (1 << nbits) - 1
    if nbits > 0 and bits != 0:
        return None
    return bytes(out)


def b64_encode(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def b64_decode(text: str, length: int) -> bytes | None:
    try:
        raw = base64.b64decode(text, validate=True)
    except (ValueError, binascii.Error):
        return None
    if len(raw) != length:
        return None
    return raw


_B64_COMMON = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
_B64_STANDARD = frozenset(_B64_COMMON + "+/")
_B64_URLSAFE = frozenset(_B64_COMMON + "-_")


def b64_decode_path_id(text: str, length: int = 16) -> bytes | None:
    """Decode a base64 id taken from a URL path.

    Payloads keep standard base64, but a path segment cannot carry a `/`, so
    an id in a path may arrive URL-safe. Both alphabets are accepted, padded or
    not; anything else, and anything that does not decode to exactly `length`
    bytes, is rejected.
    """
    if not text or not text.isascii():
        return None
    body = text.rstrip("=")
    if not body or "=" in body:
        return None
    chars = set(body)
    if chars <= _B64_STANDARD:
        normalized = body
    elif chars <= _B64_URLSAFE:
        normalized = body.replace("-", "+").replace("_", "/")
    else:
        return None
    padded = normalized + ("=" * (-len(normalized) % 4))
    try:
        raw = base64.b64decode(padded, validate=True)
    except (ValueError, binascii.Error):
        return None
    if len(raw) != length:
        return None
    return raw


def new_id_and_secret() -> tuple[bytes, bytes]:
    return os.urandom(16), os.urandom(32)


def format_token(prefix: str, key_id: bytes, secret: bytes) -> str:
    return f"{prefix}{encode_base32(key_id)}_{encode_base32(secret)}"


def _split(token: str, prefix: str) -> tuple[bytes, bytes] | None:
    if not token.startswith(prefix):
        return None
    rest = token[len(prefix) :]
    id_text, sep, secret_text = rest.partition("_")
    if sep == "" or "_" in secret_text or not id_text:
        return None
    key_id = decode_base32(id_text)
    secret = decode_base32(secret_text)
    if key_id is None or secret is None:
        return None
    if len(key_id) != 16 or len(secret) != 32:
        return None
    return key_id, secret


def parse_inference_token(token: str) -> tuple[str, bytes, bytes] | None:
    for prefix in INFERENCE_PREFIXES:
        parsed = _split(token, prefix)
        if parsed is not None:
            return prefix, parsed[0], parsed[1]
    return None


def parse_admin_token(token: str) -> tuple[bytes, bytes] | None:
    return _split(token, ADMIN_PREFIX)


def is_inference_token(token: str) -> bool:
    return token.startswith(INFERENCE_PREFIXES)


def _opaque_token() -> tuple[str, bytes]:
    raw = os.urandom(32)
    text = base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
    return text, sha256(raw)


def _decode_opaque_token(text: str) -> bytes | None:
    # Starlette decodes cookie bytes as latin-1, so a high byte arrives as a
    # non-ASCII character. Reject it instead of raising UnicodeEncodeError.
    if not text.isascii():
        return None
    padded = text + ("=" * (-len(text) % 4))
    try:
        raw = base64.urlsafe_b64decode(padded.encode("ascii"))
    except (ValueError, binascii.Error, UnicodeEncodeError):
        return None
    if len(raw) != 32:
        return None
    return raw


def new_session_cookie() -> tuple[str, bytes]:
    return _opaque_token()


def decode_session_cookie(text: str) -> bytes | None:
    return _decode_opaque_token(text)


def new_csrf() -> str:
    return _opaque_token()[0]


def new_invite_token() -> tuple[str, bytes]:
    return _opaque_token()


def decode_invite_token(text: str) -> bytes | None:
    return _decode_opaque_token(text)
