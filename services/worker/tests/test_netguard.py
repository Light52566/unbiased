import ipaddress
import socket
from collections.abc import Awaitable, Callable, Iterable

import httpcore
import httpx
import pytest

from worker.netguard import (
    BlockedURL,
    GuardedBackend,
    GuardedTransport,
    check_public_url,
    is_public_address,
)


@pytest.mark.parametrize(
    "address",
    [
        "127.0.0.1",
        "10.0.0.1",
        "172.31.255.255",
        "192.168.1.1",
        "169.254.169.254",
        "100.64.0.1",  # carrier-grade NAT
        "0.0.0.0",
        "240.0.0.1",  # reserved
        "224.0.0.1",  # multicast
        "::1",
        "::",
        "fe80::1",
        "fc00::1",
        "ff02::1",
        "::ffff:127.0.0.1",
        "::ffff:169.254.169.254",
        "2002:a00:1::",  # 6to4 wrapping 10.0.0.1
    ],
)
def test_non_public_addresses(address: str) -> None:
    assert not is_public_address(ipaddress.ip_address(address))


@pytest.mark.parametrize("address", ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111"])
def test_public_addresses(address: str) -> None:
    assert is_public_address(ipaddress.ip_address(address))


def resolver(answers: list[str]) -> Callable[[str, int], Awaitable[list[str]]]:
    async def resolve(host: str, port: int) -> list[str]:
        return answers

    return resolve


async def test_public_host_passes() -> None:
    await check_public_url("https://news.example/a", resolver(["93.184.216.34"]))


async def test_any_private_answer_blocks_the_host() -> None:
    answers = ["93.184.216.34", "2606:4700:4700::1111", "10.0.0.7"]
    with pytest.raises(BlockedURL, match="10.0.0.7"):
        await check_public_url("https://news.example/a", resolver(answers))


async def test_zoned_ipv6_answer_is_parsed() -> None:
    with pytest.raises(BlockedURL):
        await check_public_url("http://news.example/", resolver(["fe80::1%eth0"]))


@pytest.mark.parametrize(
    "url", ["ftp://news.example/", "file:///etc/passwd", "javascript:alert(1)", "http:///x"]
)
async def test_bad_scheme_or_host_is_blocked(url: str) -> None:
    with pytest.raises(BlockedURL):
        await check_public_url(url, resolver(["93.184.216.34"]))


async def test_no_answers_or_lookup_failure_blocks() -> None:
    with pytest.raises(BlockedURL):
        await check_public_url("http://news.example/", resolver([]))

    async def fail(host: str, port: int) -> list[str]:
        raise socket.gaierror("nodename nor servname provided")

    with pytest.raises(BlockedURL):
        await check_public_url("http://news.example/", fail)


async def test_resolver_gets_default_port() -> None:
    seen: list[tuple[str, int]] = []

    async def resolve(host: str, port: int) -> list[str]:
        seen.append((host, port))
        return ["93.184.216.34"]

    await check_public_url("https://News.Example/a", resolve)
    await check_public_url("http://news.example:8080/a", resolve)
    assert seen == [("news.example", 443), ("news.example", 8080)]


async def test_system_resolver_blocks_localhost() -> None:
    with pytest.raises(BlockedURL):
        await check_public_url("http://localhost/")


class RecordingBackend(httpcore.AsyncMockBackend):
    """A mock network that records which address each connection went to."""

    def __init__(self, response: bytes) -> None:
        super().__init__([response])
        self.connected: list[str] = []

    async def connect_tcp(
        self,
        host: str,
        port: int,
        timeout: float | None = None,  # noqa: ASYNC109 (httpcore's interface)
        local_address: str | None = None,
        socket_options: Iterable[httpcore.SOCKET_OPTION] | None = None,
    ) -> httpcore.AsyncNetworkStream:
        self.connected.append(host)
        return await super().connect_tcp(host, port, timeout, local_address, socket_options)


def rebinding_resolver(*answers: list[str]) -> Callable[[str, int], Awaitable[list[str]]]:
    """Answers differently on each lookup, like a short-TTL rebinding host."""
    queue = list(answers)

    async def resolve(host: str, port: int) -> list[str]:
        return queue.pop(0) if len(queue) > 1 else queue[0]

    return resolve


_BODY = "<p>Gündem haberleri</p>".encode()
TURKISH_PAGE = (
    b"HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n"
    + f"Content-Length: {len(_BODY)}\r\n\r\n".encode()
    + _BODY
)


async def test_guarded_transport_connects_to_the_checked_address() -> None:
    backend = RecordingBackend(TURKISH_PAGE)
    transport = GuardedTransport(resolver(["93.184.216.34"]), backend=backend)
    async with httpx.AsyncClient(transport=transport) as client:
        response = await client.get("http://haber.örnek.com.tr/gundem")
    assert response.status_code == 200
    assert backend.connected == ["93.184.216.34"]
    # The request still names the site, not the IP.
    assert response.request.headers["host"] == "haber.örnek.com.tr".encode("idna").decode()


async def test_rebinding_to_a_private_address_is_refused_at_connect_time() -> None:
    # Public for the pre-flight check, private by the time the client connects.
    resolve = rebinding_resolver(["93.184.216.34"], ["10.0.0.7"])
    await check_public_url("http://rebind.example/a", resolve)
    backend = RecordingBackend(TURKISH_PAGE)
    async with httpx.AsyncClient(transport=GuardedTransport(resolve, backend=backend)) as client:
        with pytest.raises(BlockedURL, match="10.0.0.7"):
            await client.get("http://rebind.example/a")
    assert backend.connected == []


async def test_guarded_backend_tries_the_next_checked_address() -> None:
    class FirstFails(RecordingBackend):
        async def connect_tcp(
            self,
            host: str,
            port: int,
            timeout: float | None = None,  # noqa: ASYNC109 (httpcore's interface)
            local_address: str | None = None,
            socket_options: Iterable[httpcore.SOCKET_OPTION] | None = None,
        ) -> httpcore.AsyncNetworkStream:
            if host == "93.184.216.34":
                self.connected.append(host)
                raise httpcore.ConnectError("refused")
            return await super().connect_tcp(host, port, timeout, local_address, socket_options)

    backend = FirstFails(TURKISH_PAGE)
    guarded = GuardedBackend(resolver(["93.184.216.34", "1.1.1.1"]), backend)
    await guarded.connect_tcp("news.example", 80)
    assert backend.connected == ["93.184.216.34", "1.1.1.1"]


async def test_guarded_backend_refuses_unix_sockets() -> None:
    with pytest.raises(BlockedURL):
        await GuardedBackend(resolver(["93.184.216.34"])).connect_unix_socket("/var/run/x.sock")
