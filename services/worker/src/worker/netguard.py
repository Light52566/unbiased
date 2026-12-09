"""Refuse to fetch URLs that point at non-public addresses (SSRF guard).

Article URLs come from feed content, so they are untrusted. Before each request,
including every redirect hop, `check_public_url` makes sure the URL is http(s) and
that every address its host resolves to is public: not loopback, private (RFC 1918,
ULA), link-local (which covers cloud metadata at 169.254.169.254), shared, reserved,
multicast or unspecified. A host is refused if any one of its addresses is not public,
so a DNS answer cannot mix a public and an internal address.

`check_public_url` alone leaves a gap: the HTTP client resolves the host again when
it connects, so a short-TTL name can answer with a public address for the check and
an internal one for the connection (DNS rebinding). `GuardedTransport` closes it by
resolving once per connection, checking those addresses and connecting to one of
them. TLS still uses the original host name for SNI and certificates, and the Host
header is unchanged.
"""

import asyncio
import ipaddress
import socket
from collections.abc import Awaitable, Callable, Iterable
from urllib.parse import urlsplit

import httpcore
import httpx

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
    await public_addresses(host, port or (443 if scheme == "https" else 80), resolve)


async def public_addresses(host: str, port: int, resolve: Resolver) -> list[IPAddress]:
    """Resolve `host` once; raise `BlockedURL` unless every address is public."""
    try:
        addresses = [_parse(a) for a in await resolve(host, port)]
    except (OSError, ValueError, UnicodeError) as exc:
        raise BlockedURL(f"cannot resolve {host!r}") from exc
    if not addresses:
        raise BlockedURL(f"{host!r} has no addresses")
    blocked = [str(a) for a in addresses if not is_public_address(a)]
    if blocked:
        raise BlockedURL(f"{host!r} resolves to non-public address {', '.join(blocked)}")
    return addresses


class GuardedBackend(httpcore.AsyncNetworkBackend):
    """Opens TCP connections only to addresses it has just checked are public."""

    def __init__(
        self,
        resolve: Resolver = system_resolver,
        backend: httpcore.AsyncNetworkBackend | None = None,
    ) -> None:
        self.resolve = resolve
        self.backend = backend or httpcore.AnyIOBackend()

    async def connect_tcp(
        self,
        host: str,
        port: int,
        timeout: float | None = None,  # noqa: ASYNC109 (httpcore's interface)
        local_address: str | None = None,
        socket_options: Iterable[httpcore.SOCKET_OPTION] | None = None,
    ) -> httpcore.AsyncNetworkStream:
        error: Exception | None = None
        for address in await public_addresses(host, port, self.resolve):
            try:
                return await self.backend.connect_tcp(
                    str(address),
                    port,
                    timeout=timeout,
                    local_address=local_address,
                    socket_options=socket_options,
                )
            except (httpcore.ConnectError, httpcore.ConnectTimeout) as exc:
                error = exc
        assert error is not None  # public_addresses never returns an empty list
        raise error

    async def connect_unix_socket(
        self,
        path: str,
        timeout: float | None = None,  # noqa: ASYNC109 (httpcore's interface)
        socket_options: Iterable[httpcore.SOCKET_OPTION] | None = None,
    ) -> httpcore.AsyncNetworkStream:
        raise BlockedURL("unix sockets are not allowed")

    async def sleep(self, seconds: float) -> None:
        await self.backend.sleep(seconds)


class GuardedTransport(httpx.AsyncHTTPTransport):
    """An httpx transport whose connections go only to checked public addresses.

    It never uses a proxy from the environment: with a proxy, the check would apply
    to the proxy instead of the site.
    """

    def __init__(
        self,
        resolve: Resolver = system_resolver,
        *,
        backend: httpcore.AsyncNetworkBackend | None = None,
    ) -> None:
        super().__init__(trust_env=False)
        # httpx does not expose the network backend, so build the pool ourselves.
        self._pool = httpcore.AsyncConnectionPool(
            ssl_context=httpx.create_ssl_context(trust_env=False),
            network_backend=GuardedBackend(resolve, backend),
        )
