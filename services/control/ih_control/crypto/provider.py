"""Credential DEK wrapping and snapshot AES-GCM.

`KeyProvider.wrap` / `unwrap` are the v1 surface. `LocalMasterKey` is the only
implementation. A cloud KMS client would be another class with the same two methods.
"""

import os
import struct
from typing import Protocol

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from ih_control.keys import MasterKey

SNAPSHOT_MAGIC = 0x49485331


class CryptoError(Exception):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


class KeyProvider(Protocol):
    def wrap(self, dek: bytes, aad: bytes) -> tuple[bytes, bytes]: ...

    def unwrap(self, dek_wrapped: bytes, nonce: bytes, aad: bytes) -> bytes: ...


def _hkdf(ikm: bytes, salt: bytes, info: bytes) -> bytes:
    return HKDF(algorithm=SHA256(), length=32, salt=salt, info=info).derive(ikm)


def credential_wrap_key(master: bytes) -> bytes:
    return _hkdf(master, b"ih-credential-v1", b"dek-wrap-v1")


def snapshot_cek(master: bytes) -> bytes:
    return _hkdf(master, b"ih-snapshot-v1", b"snapshot-cek-v1")


def credential_aad(credential_id: bytes, org_id: bytes) -> bytes:
    if len(credential_id) != 16 or len(org_id) != 16:
        raise CryptoError("aad")
    return credential_id + org_id


class LocalMasterKey:
    """Unwrap accepts the current master key and `IH_MASTER_KEY_NEXT` when set."""

    __slots__ = ("_snapshot", "_unwrap_keys", "_wrap")

    def __init__(self, current: MasterKey, nxt: MasterKey | None = None) -> None:
        wrap = credential_wrap_key(current.reveal())
        self._wrap = wrap
        self._unwrap_keys = [wrap]
        if nxt is not None:
            self._unwrap_keys.append(credential_wrap_key(nxt.reveal()))
        self._snapshot = snapshot_cek(current.reveal())

    def __repr__(self) -> str:
        return "LocalMasterKey([redacted])"

    def wrap(self, dek: bytes, aad: bytes) -> tuple[bytes, bytes]:
        nonce = os.urandom(12)
        wrapped = AESGCM(self._wrap).encrypt(nonce, dek, aad)
        return wrapped, nonce

    def unwrap(self, dek_wrapped: bytes, nonce: bytes, aad: bytes) -> bytes:
        for key in self._unwrap_keys:
            try:
                return AESGCM(key).decrypt(nonce, dek_wrapped, aad)
            except Exception:
                continue
        raise CryptoError("unwrap")

    def seal_snapshot(self, document: bytes, *, major: int, minor: int, revision: int) -> bytes:
        nonce = os.urandom(12)
        aad = struct.pack(">HHQ", major, minor, revision)
        body = AESGCM(self._snapshot).encrypt(nonce, document, aad)
        prefix = struct.pack(">IHHQ", SNAPSHOT_MAGIC, major, minor, revision)
        return prefix + nonce + body

    def open_snapshot(self, blob: bytes) -> tuple[int, int, int, bytes]:
        if len(blob) < 4 + 2 + 2 + 8 + 12 + 16:
            raise CryptoError("blob")
        magic, major, minor, revision = struct.unpack(">IHHQ", blob[:16])
        if magic != SNAPSHOT_MAGIC:
            raise CryptoError("magic")
        nonce = blob[16:28]
        aad = struct.pack(">HHQ", major, minor, revision)
        try:
            plain = AESGCM(self._snapshot).decrypt(nonce, blob[28:], aad)
        except Exception as err:
            raise CryptoError("snapshot") from err
        return major, minor, revision, plain


class ProviderSecret:
    __slots__ = ("_value",)

    def __init__(self, value: str) -> None:
        self._value = value

    def __repr__(self) -> str:
        return "ProviderSecret([redacted])"

    def __str__(self) -> str:
        return "ProviderSecret([redacted])"

    def reveal(self) -> str:
        return self._value


def encrypt_provider_secret(
    keys: LocalMasterKey, *, credential_id: bytes, org_id: bytes, secret: str
) -> tuple[bytes, bytes, bytes, bytes]:
    aad = credential_aad(credential_id, org_id)
    dek = os.urandom(32)
    dek_wrapped, dek_nonce = keys.wrap(dek, aad)
    nonce = os.urandom(12)
    ciphertext = AESGCM(dek).encrypt(nonce, secret.encode("utf-8"), aad)
    return ciphertext, nonce, dek_wrapped, dek_nonce


def decrypt_provider_secret(
    keys: LocalMasterKey,
    *,
    credential_id: bytes,
    org_id: bytes,
    ciphertext: bytes,
    nonce: bytes,
    dek_wrapped: bytes,
    dek_nonce: bytes,
) -> ProviderSecret:
    aad = credential_aad(credential_id, org_id)
    dek = keys.unwrap(dek_wrapped, dek_nonce, aad)
    try:
        plain = AESGCM(dek).decrypt(nonce, ciphertext, aad)
    except Exception as err:
        raise CryptoError("secret") from err
    return ProviderSecret(plain.decode("utf-8"))
