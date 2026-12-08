"""Refuse to fetch URLs that point at non-public addresses (SSRF guard).

Article URLs come from feed content, so they are untrusted. Before each request,
including every redirect hop, `check_public_url` makes sure the URL is http(s) and
that every address its host resolves to is public: not loopback, private (RFC 1918,
ULA), link-local (which covers cloud metadata at 169.254.169.254), shared, reserved,
multicast or unspecified. A host is refused if any one of its addresses is not public,
so a DNS answer cannot mix a public and an internal address.
"""

import asyncio
import ipaddress
import socket
from collections.abc import Awaitable, Callable
from urllib.parse import urlsplit

ALLOWED_SCHEMES = frozenset({"http", "https"})

#: Resolves (host, port) to IP address strings.
Resolver = Callable[[str, int], Awaitable[list[str]]]

IPAddress = ipaddress.IPv4Address | ipaddress.IPv6Address


class BlockedURL(Exception):
    """The URL must not be fetched."""


async def system_resolver(host: str, port: int) -> list[str]:
    infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return [str(info[4][0]) for info in infos]


def is_public_address(address: IPAddress) -> bool:
    if isinstance(address, ipaddress.IPv6Address):
        # ::ffff:a.b.c.d and the 6to4 / Teredo forms embed an IPv4 address.
        embedded = address.ipv4_mapped or address.sixtofour
        if embedded is not None:
            return is_public_address(embedded)
        if address.teredo is not None:
            return all(is_public_address(a) for a in address.teredo)
    return address.is_global and not address.is_multicast


def _parse(address: str) -> IPAddress:
    # getaddrinfo may append a zone to IPv6 link-local addresses ("fe80::1%eth0").
    return ipaddress.ip_address(address.split("%", 1)[0])


async def check_public_url(url: str, resolve: Resolver = system_resolver) -> None:
    """Raise `BlockedURL` unless `url` is http(s) and its host resolves only to public IPs."""
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError as exc:
        raise BlockedURL(f"invalid URL: {url!r}") from exc
    scheme = parts.scheme.lower()
    if scheme not in ALLOWED_SCHEMES:
        raise BlockedURL(f"scheme not allowed: {scheme!r}")
    host = parts.hostname
    if not host:
        raise BlockedURL("URL has no host")
    port = port or (443 if scheme == "https" else 80)
    try:
        addresses = [_parse(a) for a in await resolve(host, port)]
    except (OSError, ValueError, UnicodeError) as exc:
        raise BlockedURL(f"cannot resolve {host!r}") from exc
    if not addresses:
        raise BlockedURL(f"{host!r} has no addresses")
    blocked = [str(a) for a in addresses if not is_public_address(a)]
    if blocked:
        raise BlockedURL(f"{host!r} resolves to non-public address {', '.join(blocked)}")
