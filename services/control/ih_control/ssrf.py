"""Normalize a provider base URL and pin one address.

The stored URL is scheme, host, port, and path. Userinfo, query, and fragment
are removed. A result that still has them is rejected. DNS answers are checked
against the private-address list before the pin is kept.
"""

import ipaddress
import re
import socket
from dataclasses import dataclass
from urllib.parse import urlsplit, urlunsplit

_DNS = re.compile(
    r"^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$"
)
_DOTTED = re.compile(r"^(?:\d+\.){3}\d+$")

_V4 = [
    ipaddress.ip_network("0.0.0.0/8"),
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("100.64.0.0/10"),
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("169.254.0.0/16"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("224.0.0.0/4"),
    ipaddress.ip_network("240.0.0.0/4"),
]
_V6 = [
    ipaddress.ip_network("::/128"),
    ipaddress.ip_network("::1/128"),
    ipaddress.ip_network("fc00::/7"),
    ipaddress.ip_network("fe80::/10"),
    ipaddress.ip_network("ff00::/8"),
    ipaddress.ip_network("::ffff:0:0/96"),
]


class SsrfError(Exception):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


@dataclass(frozen=True)
class PinnedUrl:
    base_url: str
    server_name: str
    pinned_addr: str


def reject_if_survives(url: str) -> None:
    parts = urlsplit(url)
    if parts.username or parts.password:
        raise SsrfError("userinfo")
    if parts.query:
        raise SsrfError("query")
    if parts.fragment:
        raise SsrfError("fragment")


def default_resolve(host: str, port: int) -> list[str]:
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror as err:
        raise SsrfError("dns") from err
    found: list[str] = []
    for info in infos:
        ip = info[4][0]
        if ip not in found:
            found.append(ip)
    if not found:
        raise SsrfError("dns")
    return found


def _blocked(ip: ipaddress.IPv4Address | ipaddress.IPv6Address, *, allow_loopback: bool) -> bool:
    if getattr(ip, "ipv4_mapped", None) is not None:
        return True
    if allow_loopback and ip.is_loopback:
        return False
    networks = _V4 if isinstance(ip, ipaddress.IPv4Address) else _V6
    return any(ip in network for network in networks)


def _parse_ip(host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    if host.startswith("0x") or host.startswith("0X") or re.fullmatch(r"\d+", host):
        raise SsrfError("literal")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None
    if isinstance(ip, ipaddress.IPv4Address):
        if host != str(ip):
            raise SsrfError("literal")
        return ip
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None:
            raise SsrfError("literal")
        if host != ip.compressed:
            raise SsrfError("literal")
        return ip
    if _DOTTED.fullmatch(host) or ":" in host:
        raise SsrfError("literal")
    return None


def _loopback_name(host: str, ip: ipaddress.IPv4Address | ipaddress.IPv6Address | None) -> bool:
    if host in {"localhost", "ip6-localhost"}:
        return True
    return ip is not None and ip.is_loopback


def normalize_base_url(
    raw: str,
    *,
    allow_insecure: bool,
    resolve=default_resolve,
) -> PinnedUrl:
    if not raw or len(raw) > 2048 or any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        raise SsrfError("url")
    parts = urlsplit(raw.strip())
    scheme = parts.scheme.lower()
    if scheme not in {"https", "http"}:
        raise SsrfError("scheme")
    if parts.hostname is None:
        raise SsrfError("host")
    host = parts.hostname.lower().rstrip(".")
    if host.startswith("[") or host.endswith("]") or "\\" in host or "@" in host:
        raise SsrfError("host")
    try:
        literal = _parse_ip(host)
    except SsrfError:
        raise
    if literal is None and not _DNS.fullmatch(host):
        raise SsrfError("host")
    loopback = _loopback_name(host, literal)
    if scheme != "https" and not (allow_insecure and loopback):
        raise SsrfError("scheme")
    port = parts.port
    if port is None:
        port = 443 if scheme == "https" else 80
    if literal is not None:
        answers = [str(literal)]
    else:
        answers = resolve(host, port)
    parsed: list[ipaddress.IPv4Address | ipaddress.IPv6Address] = []
    allow_loopback = allow_insecure and loopback
    for answer in answers:
        try:
            ip = ipaddress.ip_address(answer)
        except ValueError as err:
            raise SsrfError("dns") from err
        if _blocked(ip, allow_loopback=allow_loopback):
            raise SsrfError("address")
        parsed.append(ip)
    if not parsed:
        raise SsrfError("dns")
    # Prefer IPv4 when the name has one. An IPv6 address that is first in DNS
    # but unreachable would pin the gateway to a black hole, and using that
    # address as the TLS name fails certificate checks.
    v4 = [ip for ip in parsed if isinstance(ip, ipaddress.IPv4Address)]
    chosen = v4[0] if v4 else parsed[0]
    if isinstance(chosen, ipaddress.IPv6Address):
        pinned = f"[{chosen.compressed}]:{port}"
    else:
        pinned = f"{chosen}:{port}"
    if literal is not None and isinstance(chosen, ipaddress.IPv6Address):
        host_text = chosen.compressed
        netloc = f"[{host_text}]:{port}" if parts.port is not None else f"[{host_text}]"
        server_name = host_text
    elif literal is not None:
        host_text = str(chosen)
        netloc = f"{host_text}:{port}" if parts.port is not None else host_text
        server_name = host_text
    else:
        netloc = f"{host}:{port}" if parts.port is not None else host
        server_name = host
    path = parts.path or ""
    base_url = urlunsplit((scheme, netloc, path, "", ""))
    reject_if_survives(base_url)
    return PinnedUrl(base_url=base_url, server_name=server_name, pinned_addr=pinned)
