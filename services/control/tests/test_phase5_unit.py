"""Unit checks that do not need Postgres."""

import stat

import pytest

from ih_control.auth.passwords import HASHER, hash_password
from ih_control.bootstrap import write_bootstrap_password
from ih_control.crypto.provider import (
    LocalMasterKey,
    ProviderSecret,
    decrypt_provider_secret,
    encrypt_provider_secret,
)
from ih_control.ids import uuid7
from ih_control.keys import MasterKey
from ih_control.ssrf import SsrfError, normalize_base_url, reject_if_survives
from ih_control.tokens import (
    decode_base32,
    decode_invite_token,
    decode_session_cookie,
    encode_base32,
    new_invite_token,
    new_session_cookie,
    parse_admin_token,
    parse_inference_token,
)


def _resolve(host: str, _port: int) -> list[str]:
    if host == "example.com":
        return ["203.0.113.10"]
    if host == "evil.example":
        return ["10.0.0.1"]
    if host == "mapped.example":
        return ["::ffff:169.254.169.254"]
    raise SsrfError("dns")


def test_argon2_parameters_match_the_phase() -> None:
    assert HASHER.time_cost == 2
    assert HASHER.memory_cost == 19456
    assert HASHER.parallelism == 1
    encoded = hash_password("correct horse battery staple")
    assert "m=19456,t=2,p=1" in encoded


def test_bootstrap_file_mode_and_stdout(tmp_path, capsys) -> None:
    path = tmp_path / "bootstrap-password"
    password = write_bootstrap_password(path)
    out, err = capsys.readouterr()
    assert password not in out
    assert password not in err
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert path.read_text(encoding="utf-8").strip() == password


def test_base32_matches_the_gateway_vectors() -> None:
    assert encode_base32(b"foobar") == "MZXW6YTBOI"
    assert decode_base32("MZXW6YTBOI") == b"foobar"
    assert decode_base32("mzxw6ytboi") == b"foobar"


def test_admin_prefix_is_not_an_inference_token() -> None:
    assert parse_inference_token("ihk_admin_MZXW6YTBOI_MZXW6YTBOI") is None
    assert parse_admin_token("ihk_live_MZXW6YTBOI_MZXW6YTBOI") is None


def test_envelope_round_trip_and_wrapped_dek_hides_the_secret() -> None:
    secret = "provider-secret-plaintext"
    keys = LocalMasterKey(MasterKey(b"m" * 32))
    credential_id = uuid7()
    org_id = uuid7()
    ciphertext, nonce, dek_wrapped, dek_nonce = encrypt_provider_secret(
        keys, credential_id=credential_id.bytes, org_id=org_id.bytes, secret=secret
    )
    assert secret.encode("utf-8") not in dek_wrapped
    assert secret.encode("utf-8") not in ciphertext
    opened = decrypt_provider_secret(
        keys,
        credential_id=credential_id.bytes,
        org_id=org_id.bytes,
        ciphertext=ciphertext,
        nonce=nonce,
        dek_wrapped=dek_wrapped,
        dek_nonce=dek_nonce,
    )
    assert opened.reveal() == secret
    assert secret not in repr(opened)
    assert secret not in repr(keys)


def test_provider_secret_repr_is_redacted() -> None:
    secret = ProviderSecret("super-secret-value")
    assert "super-secret-value" not in repr(secret)
    assert "super-secret-value" not in str(secret)


def test_ssrf_rejects_the_phase_matrix() -> None:
    with pytest.raises(SsrfError):
        normalize_base_url("http://169.254.169.254/", allow_insecure=False, resolve=_resolve)
    with pytest.raises(SsrfError):
        normalize_base_url("http://127.0.0.1/", allow_insecure=False, resolve=_resolve)
    with pytest.raises(SsrfError):
        normalize_base_url("https://evil.example/v1", allow_insecure=False, resolve=_resolve)
    with pytest.raises(SsrfError):
        normalize_base_url(
            "https://[::ffff:169.254.169.254]/", allow_insecure=False, resolve=_resolve
        )
    with pytest.raises(SsrfError):
        normalize_base_url("https://127.0.0.01/", allow_insecure=False, resolve=_resolve)
    with pytest.raises(SsrfError):
        normalize_base_url("https://2130706433/", allow_insecure=False, resolve=_resolve)
    with pytest.raises(SsrfError):
        reject_if_survives("https://user:pass@example.com/v1?q=1")
    cleaned = normalize_base_url(
        "https://user:pass@example.com/v1?q=1#frag", allow_insecure=False, resolve=_resolve
    )
    assert cleaned.base_url == "https://example.com/v1"
    assert "user" not in cleaned.base_url
    assert "q=1" not in cleaned.base_url
    assert cleaned.server_name == "example.com"
    assert cleaned.pinned_addr == "203.0.113.10:443"
    allowed = normalize_base_url("http://127.0.0.1/v1", allow_insecure=True, resolve=_resolve)
    assert allowed.base_url == "http://127.0.0.1/v1"
    dual = normalize_base_url(
        "https://dual.example/v1/",
        allow_insecure=False,
        resolve=lambda _host, _port: ["2001:db8::1", "203.0.113.20"],
    )
    assert dual.base_url == "https://dual.example/v1/"
    assert dual.server_name == "dual.example"
    assert dual.pinned_addr == "203.0.113.20:443"


def test_snapshot_seal_round_trip() -> None:
    keys = LocalMasterKey(MasterKey(b"m" * 32))
    blob = keys.seal_snapshot(b'{"ok":true}', major=1, minor=0, revision=4)
    major, minor, revision, plain = keys.open_snapshot(blob)
    assert (major, minor, revision, plain) == (1, 0, 4, b'{"ok":true}')
    assert b'{"ok":true}' not in blob


def test_non_ascii_session_and_invite_tokens_are_rejected() -> None:
    cookie, _digest = new_session_cookie()
    invite, _digest = new_invite_token()
    assert decode_session_cookie(cookie) is not None
    assert decode_invite_token(invite) is not None
    assert decode_session_cookie("caf\u00e9") is None
    assert decode_invite_token("caf\u00e9") is None
