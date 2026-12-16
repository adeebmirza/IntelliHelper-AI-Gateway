import base64

import pytest

from ih_control.keys import MasterKeyError, load_master_key


def _write(tmp_path, text: str, mode: int):
    path = tmp_path / "master.key"
    path.write_text(text, encoding="utf-8")
    path.chmod(mode)
    return path


def test_loads_0600_key_and_redacts_repr(tmp_path) -> None:
    encoded = base64.b64encode(b"\x11" * 32).decode("ascii")
    path = _write(tmp_path, encoded + "\n", 0o600)
    key = load_master_key(path)
    rendered = f"{key!r} {key}"
    assert rendered == "MasterKey([redacted]) MasterKey([redacted])"
    assert encoded not in rendered


def test_rejects_wrong_mode(tmp_path) -> None:
    encoded = base64.b64encode(b"\x11" * 32).decode("ascii")
    path = _write(tmp_path, encoded, 0o644)
    with pytest.raises(MasterKeyError) as caught:
        load_master_key(path)
    assert caught.value.code == "mode"
    assert encoded not in str(caught.value)


def test_rejects_bad_length_and_encoding(tmp_path) -> None:
    short = base64.b64encode(b"\x11" * 16).decode("ascii")
    with pytest.raises(MasterKeyError) as length_error:
        load_master_key(_write(tmp_path, short, 0o600))
    assert length_error.value.code == "length"

    with pytest.raises(MasterKeyError) as encoding_error:
        load_master_key(_write(tmp_path, "not base64!!!", 0o600))
    assert encoding_error.value.code == "encoding"
    assert "not base64" not in str(encoding_error.value)
