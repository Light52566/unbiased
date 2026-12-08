import ipaddress
import socket
from collections.abc import Awaitable, Callable

import pytest

from worker.netguard import BlockedURL, check_public_url, is_public_address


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
