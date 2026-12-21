"""Delete side of the object store. The data plane is the only writer.

Retention needs to remove the sealed body of a row before the row's partition
goes away, so the control plane needs the same SigV4 signing the gateway uses
for PUT. A body is already encrypted with `snapshot_cek` on the wire, so a
plain HTTP endpoint is the supported shape here too.
"""

import hashlib
import hmac
import os
from collections.abc import Callable
from datetime import datetime, timezone
from urllib.parse import urlsplit

import httpx

TIMEOUT_S = 5.0
EMPTY_PAYLOAD_HASH = hashlib.sha256(b"").hexdigest()
_UNRESERVED = "-_.~"


class ObjectError(Exception):
    pass


def _encode(value: str) -> str:
    return "".join(
        char if char.isascii() and (char.isalnum() or char in _UNRESERVED) else f"%{ord(char):02X}"
        for char in value
    )


def _encode_path(path: str) -> str:
    return "/".join(_encode(part) for part in path.split("/"))


def _mac(key: bytes, message: str) -> bytes:
    return hmac.new(key, message.encode("utf-8"), hashlib.sha256).digest()


class ObjectStore:
    def __init__(
        self,
        *,
        endpoint: str,
        bucket: str,
        access_key: str,
        secret_key: str,
        region: str = "us-east-1",
    ) -> None:
        self.endpoint = endpoint.rstrip("/")
        self.bucket = bucket
        self.access_key = access_key
        self.secret_key = secret_key
        self.region = region

    @classmethod
    def from_env(cls) -> "ObjectStore | None":
        """`None` means object storage is not configured."""

        def read(name: str) -> str | None:
            value = os.environ.get(name)
            return value if value else None

        endpoint = read("IH_OBJECT_STORE_URL")
        bucket = read("IH_OBJECT_STORE_BUCKET")
        access_key = read("IH_OBJECT_STORE_ACCESS_KEY")
        secret_key = read("IH_OBJECT_STORE_SECRET_KEY")
        if not (endpoint and bucket and access_key and secret_key):
            return None
        return cls(
            endpoint=endpoint,
            bucket=bucket,
            access_key=access_key,
            secret_key=secret_key,
            region=read("IH_OBJECT_STORE_REGION") or "us-east-1",
        )

    def delete(self, key: str) -> None:
        """A key that is already gone is not an error: retention is idempotent."""
        url = f"{self.endpoint}/{self.bucket}/{key}"
        parts = urlsplit(url)
        host = parts.netloc
        now = datetime.now(timezone.utc)
        amz_date = now.strftime("%Y%m%dT%H%M%SZ")
        date_stamp = now.strftime("%Y%m%d")
        canonical_uri = f"/{_encode(self.bucket)}/{_encode_path(key)}"
        canonical_headers = (
            f"host:{host}\nx-amz-content-sha256:{EMPTY_PAYLOAD_HASH}\nx-amz-date:{amz_date}\n"
        )
        signed_headers = "host;x-amz-content-sha256;x-amz-date"
        canonical_request = (
            f"DELETE\n{canonical_uri}\n\n{canonical_headers}\n"
            f"{signed_headers}\n{EMPTY_PAYLOAD_HASH}"
        )
        scope = f"{date_stamp}/{self.region}/s3/aws4_request"
        string_to_sign = (
            f"AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n"
            f"{hashlib.sha256(canonical_request.encode('utf-8')).hexdigest()}"
        )
        signing = _mac(f"AWS4{self.secret_key}".encode("utf-8"), date_stamp)
        signing = _mac(signing, self.region)
        signing = _mac(signing, "s3")
        signing = _mac(signing, "aws4_request")
        signature = hmac.new(signing, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
        authorization = (
            f"AWS4-HMAC-SHA256 Credential={self.access_key}/{scope}, "
            f"SignedHeaders={signed_headers}, Signature={signature}"
        )
        try:
            response = httpx.request(
                "DELETE",
                url,
                timeout=TIMEOUT_S,
                follow_redirects=False,
                headers={
                    "host": host,
                    "x-amz-date": amz_date,
                    "x-amz-content-sha256": EMPTY_PAYLOAD_HASH,
                    "authorization": authorization,
                },
            )
        except httpx.HTTPError as err:
            raise ObjectError("unreachable") from err
        if response.status_code not in (200, 204, 404):
            raise ObjectError(f"rejected:{response.status_code}")


def object_deleter() -> "Callable[[str], None] | None":
    store = ObjectStore.from_env()
    return None if store is None else store.delete


__all__ = ["ObjectError", "ObjectStore", "object_deleter"]
