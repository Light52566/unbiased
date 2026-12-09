"""News-sitemap ingestion (#131): AP and Reuters publish sitemaps, not RSS."""

import gzip
import ipaddress
from collections.abc import AsyncIterator, Callable
from datetime import UTC, datetime
from pathlib import Path

import httpx
import pytest

from worker.fetch import MAX_BODY_BYTES, FeedFetcher, FetchStatus, MemoryFetchStore, Source
from worker.netguard import Resolver
from worker.sitemap import is_sitemap, parse_sitemap

FEEDS = Path(__file__).parent / "fixtures" / "feeds"
NOW = datetime(2026, 12, 7, 20, 0, tzinfo=UTC)
Handler = Callable[[httpx.Request], httpx.Response]


class Server:
    """Serves fixed responses by URL (404 otherwise) and records every request."""

    def __init__(self, routes: dict[str, Handler]) -> None:
        self.routes = routes
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        handler = self.routes.get(str(request.url))
        return handler(request) if handler else httpx.Response(404)

    def feed_requests(self) -> list[httpx.Request]:
        return [r for r in self.requests if not r.url.path.endswith("/robots.txt")]


def feed(name: str) -> Handler:
    body = (FEEDS / name).read_bytes()
    return lambda request: httpx.Response(200, content=body)


WIRE = Source(
    id="wire",
    feed_url="https://wire.example.com/news-sitemap-index.xml",
    country="US",
    language="en",
)
CHILD_0 = "https://wire.example.com/news-sitemap/?from=0"
CHILD_100 = "https://wire.example.com/news-sitemap/?from=100"
ELSEWHERE = "https://elsewhere.example.net/news-sitemap.xml"


async def public(host: str, port: int) -> list[str]:
    """Fake DNS: IP literals resolve to themselves, host names to a public address."""
    try:
        return [str(ipaddress.ip_address(host))]
    except ValueError:
        return ["93.184.216.34"]


async def private(host: str, port: int) -> list[str]:
    return ["10.0.0.5"]


def index_server(extra: dict[str, Handler] | None = None) -> Server:
    routes = {
        WIRE.feed_url: feed("news_sitemap_index.xml"),
        CHILD_0: feed("en_news_sitemap.xml"),
        CHILD_100: feed("tr_news_sitemap.xml"),
        ELSEWHERE: feed("en_news_sitemap.xml"),
    }
    return Server(routes | (extra or {}))


def fetcher(
    server: Server,
    store: MemoryFetchStore,
    resolve: Resolver = public,
    max_body_bytes: int = MAX_BODY_BYTES,
) -> FeedFetcher:
    client = httpx.AsyncClient(transport=httpx.MockTransport(server))
    return FeedFetcher(
        client, store, clock=lambda: NOW, resolve=resolve, max_body_bytes=max_body_bytes
    )


class Chunks(httpx.AsyncByteStream):
    """A streamed body with no Content-Length, so only the bytes read reveal its size."""

    def __init__(self, chunk: bytes, count: int) -> None:
        self.chunk, self.count, self.sent = chunk, count, 0

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for _ in range(self.count):
            self.sent += 1
            yield self.chunk


def test_parses_news_entries_and_skips_pages_without_news_or_title() -> None:
    parsed = parse_sitemap((FEEDS / "en_news_sitemap.xml").read_bytes())

    assert parsed.children == []
    assert [(e.title, e.language) for e in parsed.entries] == [
        ("Senate passes stopgap budget after late-night vote", "en"),
        ("El Senado aprueba un presupuesto provisional", "es"),
    ]
    assert parsed.entries[0].published_at == datetime(2026, 12, 8, 0, 30, tzinfo=UTC)
    assert parsed.entries[1].published_at == datetime(2026, 12, 7, tzinfo=UTC)


def test_sniffs_sitemaps_but_not_feeds() -> None:
    assert is_sitemap((FEEDS / "news_sitemap_index.xml").read_bytes())
    assert is_sitemap((FEEDS / "tr_news_sitemap.xml").read_bytes())
    assert not is_sitemap((FEEDS / "en_rss.xml").read_bytes())
    assert not is_sitemap((FEEDS / "tr_atom.xml").read_bytes())


@pytest.mark.parametrize(
    "body",
    [
        b'<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><urlset>&a;</urlset>',
        b"<urlset><url>",
        b'<rss version="2.0"><channel/></rss>',
    ],
)
def test_rejects_entities_broken_xml_and_other_documents(body: bytes) -> None:
    with pytest.raises(ValueError):
        parse_sitemap(body)


async def test_news_sitemap_as_feed_url_returns_items() -> None:
    source = Source(id="ap", feed_url=CHILD_0, country="US", language="en")
    store = MemoryFetchStore()
    result = await fetcher(index_server(), store).fetch_source(source)

    assert (result.status, result.new_items) == (FetchStatus.OK, 2)
    item = store.items[("ap", "https://wire.example.com/article/senate-budget-vote-1a2b3c")]
    assert item.url == item.guid
    assert (item.summary, item.country, item.language) == (None, "US", "en")


async def test_index_reads_children_on_its_own_host_only() -> None:
    server, store = index_server(), MemoryFetchStore()
    result = await fetcher(server, store).fetch_source(WIRE)

    assert (result.status, result.new_items) == (FetchStatus.OK, 3)
    turkish = store.items[("wire", "https://wire.example.com/tr/haber/meclis-butce-gorusmeleri")]
    assert (turkish.language, turkish.title) == ("tr", "Meclis'te bütçe görüşmeleri sürüyor")
    assert turkish.published_at == datetime(2026, 12, 7, 18, 0, tzinfo=UTC)
    assert all(r.url.host != "elsewhere.example.net" for r in server.requests)


async def test_child_disallowed_by_robots_is_skipped() -> None:
    robots = "User-agent: *\nDisallow: /news-sitemap/?from=100\n"
    server = index_server(
        {"https://wire.example.com/robots.txt": lambda r: httpx.Response(200, text=robots)}
    )
    store = MemoryFetchStore()
    result = await fetcher(server, store).fetch_source(WIRE)

    assert (result.status, result.new_items) == (FetchStatus.OK, 2)
    assert CHILD_100 not in {str(r.url) for r in server.requests}


async def test_index_and_children_on_private_addresses_are_never_requested() -> None:
    # Children share the index's host, and every hop is checked, the index's too.
    server, store = index_server(), MemoryFetchStore()
    result = await fetcher(server, store, resolve=private).fetch_source(WIRE)

    assert result.status is FetchStatus.NETWORK_ERROR
    assert "non-public address" in (result.state.last_error or "")
    assert server.requests == []
    assert store.items == {}


async def test_child_redirect_to_private_address_is_blocked() -> None:
    def to_internal(request: httpx.Request) -> httpx.Response:
        return httpx.Response(302, headers={"Location": "http://10.0.0.5/sitemap.xml"})

    server = index_server({CHILD_0: to_internal})
    store = MemoryFetchStore()
    result = await fetcher(server, store).fetch_source(WIRE)

    assert (result.status, result.new_items) == (FetchStatus.OK, 1)
    assert all(r.url.host != "10.0.0.5" for r in server.requests)


async def test_partly_failed_index_lists_skipped_children_in_result() -> None:
    server = index_server({CHILD_100: lambda r: httpx.Response(503)})
    store = MemoryFetchStore()
    result = await fetcher(server, store).fetch_source(WIRE)

    assert (result.status, result.new_items) == (FetchStatus.OK, 2)
    assert [s.split(": ", 1)[0] for s in result.skipped_sitemaps] == [CHILD_100, ELSEWHERE]
    assert "503" in result.skipped_sitemaps[0]
    assert "not on the index's host" in result.skipped_sitemaps[1]


async def test_index_with_no_readable_child_keeps_the_skipped_children() -> None:
    down = {c: (lambda r: httpx.Response(503)) for c in (CHILD_0, CHILD_100)}
    store = MemoryFetchStore()
    result = await fetcher(index_server(down), store).fetch_source(WIRE)

    assert result.status is FetchStatus.PARSE_ERROR
    skipped = store.states["wire"].skipped_sitemaps
    assert [s.url for s in skipped] == [CHILD_0, CHILD_100, ELSEWHERE]
    assert result.skipped_sitemaps == tuple(str(s) for s in skipped)


async def test_fully_read_feed_has_no_skipped_sitemaps() -> None:
    source = Source(id="ap", feed_url=CHILD_0, country="US", language="en")
    result = await fetcher(index_server(), MemoryFetchStore()).fetch_source(source)

    assert result.skipped_sitemaps == ()


TR_PADDED = (FEEDS / "tr_news_sitemap.xml").read_bytes() + b"<!-- " + b"x" * 4096 + b" -->"


@pytest.mark.parametrize(
    "oversized",
    [
        # Content-Length says so up front.
        lambda r: httpx.Response(200, content=TR_PADDED),
        # No Content-Length: the cap trips while streaming.
        lambda r: httpx.Response(200, stream=Chunks(b"x" * 1024, 64)),
    ],
    ids=["content-length", "streamed"],
)
async def test_oversized_child_is_skipped_with_a_reason(oversized: Handler) -> None:
    server = index_server({CHILD_100: oversized})
    store = MemoryFetchStore()
    result = await fetcher(server, store, max_body_bytes=4096).fetch_source(WIRE)

    assert (result.status, result.new_items) == (FetchStatus.OK, 2)
    assert result.skipped_sitemaps[0] == f"{CHILD_100}: response larger than 4096 bytes"
    assert all(item.language != "tr" for item in store.items.values())


async def test_streamed_body_stops_being_read_at_the_cap() -> None:
    body = Chunks(b"x" * 1024, 1000)
    server = index_server({CHILD_100: lambda r: httpx.Response(200, stream=body)})
    await fetcher(server, MemoryFetchStore(), max_body_bytes=4096).fetch_source(WIRE)

    assert body.sent == 5


async def test_oversized_top_level_sitemap_is_a_parse_error() -> None:
    server = index_server({WIRE.feed_url: lambda r: httpx.Response(200, content=TR_PADDED)})
    store = MemoryFetchStore()
    result = await fetcher(server, store, max_body_bytes=4096).fetch_source(WIRE)

    assert result.status is FetchStatus.PARSE_ERROR
    assert result.state.last_error == "response larger than 4096 bytes"
    assert store.items == {}
    assert CHILD_0 not in {str(r.url) for r in server.requests}


async def test_body_under_the_cap_is_read_whole_when_streamed() -> None:
    tr = (FEEDS / "tr_news_sitemap.xml").read_bytes()
    source = Source(id="aa", feed_url=CHILD_100, country="TR", language="tr")
    server = index_server({CHILD_100: lambda r: httpx.Response(200, stream=Chunks(tr, 1))})
    store = MemoryFetchStore()
    result = await fetcher(server, store, max_body_bytes=len(tr)).fetch_source(source)

    assert (result.status, result.new_items) == (FetchStatus.OK, 1)


async def test_gzipped_body_is_decoded_and_capped_at_its_decoded_size() -> None:
    tr = (FEEDS / "tr_news_sitemap.xml").read_bytes()
    zipped = gzip.compress(tr)
    source = Source(id="aa", feed_url=CHILD_100, country="TR", language="tr")

    def serve(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=zipped, headers={"Content-Encoding": "gzip"})

    store = MemoryFetchStore()
    server = index_server({CHILD_100: serve})
    ok = await fetcher(server, store, max_body_bytes=len(tr)).fetch_source(source)
    assert (ok.status, ok.new_items) == (FetchStatus.OK, 1)

    capped = await fetcher(server, store, max_body_bytes=len(tr) - 1).fetch_source(source)
    assert capped.status is FetchStatus.PARSE_ERROR
