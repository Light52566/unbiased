from pathlib import Path

import httpx

from worker.feedcheck import check_feeds, load_sources, report
from worker.fetch import FetchStatus

FIXTURES = Path(__file__).parent / "fixtures"
EMPTY_RSS = b'<?xml version="1.0"?><rss version="2.0"><channel><title>x</title></channel></rss>'


async def public_resolve(host: str, port: int) -> list[str]:
    """Fake DNS: the *.example hosts have no real records."""
    return ["93.184.216.34"]


def handler(request: httpx.Request) -> httpx.Response:
    url = str(request.url)
    if url.endswith("/robots.txt"):
        return httpx.Response(404)
    if url == "https://news.example.com/rss.xml":
        return httpx.Response(200, content=(FIXTURES / "feeds" / "en_rss.xml").read_bytes())
    if url == "https://haber.example.com.tr/atom.xml":
        return httpx.Response(200, content=(FIXTURES / "feeds" / "tr_atom.xml").read_bytes())
    if url == "https://empty.example.com/feed":
        return httpx.Response(200, content=EMPTY_RSS)
    return httpx.Response(404)


async def test_reports_items_per_feed_and_flags_dead_or_empty_ones() -> None:
    entries = load_sources(FIXTURES / "sources" / "xx.yaml")
    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    checks = {c.name: c for c in await check_feeds(entries, client, public_resolve)}

    assert (checks["Example News"].status, checks["Example News"].items) == (FetchStatus.OK, 2)
    turkish = checks["Örnek Haber"]
    assert (turkish.status, turkish.items, turkish.ok) == (FetchStatus.OK, 2, True)
    assert checks["Wire Without Feed"].ok and checks["Wire Without Feed"].status is None
    dead = checks["Dead Feed"]
    assert (dead.status, dead.error, dead.ok) == (FetchStatus.HTTP_ERROR, "HTTP 404", False)
    empty = checks["Empty Feed"]
    assert (empty.status, empty.items, empty.ok) == (FetchStatus.OK, 0, False)

    text = report(list(checks.values()))
    assert "OK      2  Örnek Haber  https://haber.example.com.tr/atom.xml" in text
    assert "FAIL    0  Dead Feed" in text
    assert "SKIP   -  Wire Without Feed (no feed)" in text
    assert text.endswith("2/4 feeds returned items")


async def test_robots_disallow_counts_as_failure() -> None:
    def blocked(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/robots.txt":
            return httpx.Response(200, text="User-agent: *\nDisallow: /\n")
        return handler(request)

    entries = load_sources(FIXTURES / "sources" / "xx.yaml")[:2]
    client = httpx.AsyncClient(transport=httpx.MockTransport(blocked))
    checks = await check_feeds(entries, client, public_resolve)

    assert [c.status for c in checks] == [FetchStatus.BLOCKED_BY_ROBOTS] * 2
    assert not any(c.ok for c in checks)
