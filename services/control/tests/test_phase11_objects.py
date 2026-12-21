"""The retention side of the object store: a signed DELETE, and its failure modes."""

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from ih_control.usage.objects import ObjectError, ObjectStore, object_deleter


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args) -> None:
        return

    def do_DELETE(self) -> None:
        seen = self.server.seen
        seen.append(
            {
                "path": self.path,
                "host": self.headers.get("host"),
                "authorization": self.headers.get("authorization"),
                "signed": self.headers.get("x-amz-content-sha256"),
                "date": self.headers.get("x-amz-date"),
            }
        )
        self.send_response(self.server.status)
        self.send_header("content-length", "0")
        self.end_headers()


@pytest.fixture
def store():
    server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    server.seen = []
    server.status = 204
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address[:2]
    opened = ObjectStore(
        endpoint=f"http://{host}:{port}",
        bucket="ih-bodies",
        access_key="AKIAEXAMPLE",
        secret_key="secret",
    )
    try:
        yield opened, server
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_a_delete_signs_the_request(store) -> None:
    opened, server = store
    opened.delete("bodies/org/20260307/request.sealed")
    seen = server.seen[0]
    assert seen["path"] == "/ih-bodies/bodies/org/20260307/request.sealed"
    assert seen["host"] == f"127.0.0.1:{server.server_address[1]}"
    assert seen["authorization"].startswith("AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/")
    assert "SignedHeaders=host;x-amz-content-sha256;x-amz-date" in seen["authorization"]
    assert seen["signed"] == "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    assert seen["date"]


def test_a_missing_object_is_not_an_error(store) -> None:
    opened, server = store
    server.status = 404
    opened.delete("bodies/gone.sealed")


def test_a_rejected_delete_raises(store) -> None:
    opened, server = store
    server.status = 403
    with pytest.raises(ObjectError):
        opened.delete("bodies/denied.sealed")


def test_no_object_store_means_no_deleter(monkeypatch) -> None:
    for name in (
        "IH_OBJECT_STORE_URL",
        "IH_OBJECT_STORE_BUCKET",
        "IH_OBJECT_STORE_ACCESS_KEY",
        "IH_OBJECT_STORE_SECRET_KEY",
    ):
        monkeypatch.delenv(name, raising=False)
    assert object_deleter() is None
    monkeypatch.setenv("IH_OBJECT_STORE_URL", "http://127.0.0.1:9000")
    monkeypatch.setenv("IH_OBJECT_STORE_BUCKET", "ih-bodies")
    monkeypatch.setenv("IH_OBJECT_STORE_ACCESS_KEY", "key")
    monkeypatch.setenv("IH_OBJECT_STORE_SECRET_KEY", "secret")
    assert object_deleter() is not None
