"""Plain sitemaps with an `article_path` (#589): ANKA Haber has no feed and no news
sitemap, only a ~12 MB sitemap of every page, newest first, without titles."""

from collections.abc import AsyncIterator, Iterable
from datetime import UTC, datetime, timedelta
from pathlib import Path

import httpx
import pytest

from worker.fetch import (
    MAX_BODY_BYTES,
    MAX_PLAIN_SITEMAP_BYTES,
    PLAIN_SITEMAP_WINDOW,
    FeedFetcher,
    FetchStatus,
    MemoryFetchStore,
    Source,
)
from worker.sitemap import STALE_RUN, PlainSitemapReader

FEEDS = Path(__file__).parent / "fixtures" / "feeds"
PLAIN = (FEEDS / "tr_plain_sitemap.xml").read_bytes()
NOW = datetime(2026, 12, 7, 20, 0, tzinfo=UTC)
SINCE = NOW - PLAIN_SITEMAP_WINDOW
FEED_URL = "https://ajans.example.com.tr/sitemap/1.xml"
BASE = "https://ajans.example.com.tr/haber/"
#: The fixture's `/haber/` pages with a lastmod in the window, newest first.
RECENT = [
    BASE + "meclis-butce-gorusmeleri-123",
    BASE + "merkez-bankasi-faiz-karari-122",
    BASE + "izmir-deprem-tatbikati-120",
]
ANKA = Source(id="anka", feed_url=FEED_URL, country="TR", language="tr", article_path="/haber/")
SM_OPEN = b'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'


def url_entry(path: str, lastmod: datetime) -> bytes:
    return f"<url><loc>https://ajans.example.com.tr{path}</loc>" \
        f"<lastmod>{lastmod.isoformat()}</lastmod></url>".encode()  # fmt: skip


def read(body: bytes, chunk_size: int | None = None, **kwargs: int) -> list[str]:
    reader = PlainSitemapReader("/haber/", SINCE, **kwargs)
    size = chunk_size or len(body)
    for i in range(0, len(body), size):
        reader.feed(body[i : i + size])
    return [e.url for e in reader.close()]


class Stream(httpx.AsyncByteStream):
    """A streamed body with no Content-Length that counts the chunks sent."""

    def __init__(self, chunks: Iterable[bytes]) -> None:
        self.chunks, self.sent = chunks, 0

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for chunk in self.chunks:
            self.sent += 1
            yield chunk


async def public(host: str, port: int) -> list[str]:
    return ["93.184.216.34"]


def fetcher(
    store: MemoryFetchStore,
    serve: httpx.Response,
    *,
    max_body_bytes: int = MAX_BODY_BYTES,
    max_plain_sitemap_bytes: int = MAX_PLAIN_SITEMAP_BYTES,
) -> FeedFetcher:
    def handle(request: httpx.Request) -> httpx.Response:
        return serve if str(request.url) == FEED_URL else httpx.Response(404)

    client = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    return FeedFetcher(
        client,
        store,
        clock=lambda: NOW,
        resolve=public,
        max_body_bytes=max_body_bytes,
        max_plain_sitemap_bytes=max_plain_sitemap_bytes,
    )


# ── PlainSitemapReader ────────────────────────────────────────────────────────────


def test_keeps_recent_article_pages_newest_first() -> None:
    # Category pages, pages without lastmod and old pages are left out.
    assert read(PLAIN) == RECENT


def test_entries_have_no_title_or_language_and_an_aware_date() -> None:
    reader = PlainSitemapReader("/haber/", SINCE)
    reader.feed(PLAIN)
    first = reader.close()[0]
    assert (first.title, first.language) == ("", None)
    assert first.published_at == datetime(2026, 12, 7, 16, 30, tzinfo=UTC)


def test_reading_byte_by_byte_gives_the_same_entries() -> None:
    assert read(PLAIN, chunk_size=1) == RECENT


def test_out_of_order_entries_are_sorted_newest_first() -> None:
    body = (
        SM_OPEN
        + url_entry("/haber/a", NOW - timedelta(hours=5))
        + url_entry("/haber/b", NOW - timedelta(hours=1))
        + b"</urlset>"
    )
    assert read(body) == [BASE + "b", BASE + "a"]


def test_stops_at_the_cap() -> None:
    reader = PlainSitemapReader("/haber/", SINCE, max_entries=2)
    reader.feed(PLAIN)
    assert reader.done
    assert [e.url for e in reader.close()] == RECENT[:2]


def test_stops_after_a_run_of_old_entries() -> None:
    old = b"".join(
        url_entry(f"/haber/eski-{i}", SINCE - timedelta(days=1)) for i in range(STALE_RUN)
    )
    late = url_entry("/haber/gec-eklenen", NOW)
    reader = PlainSitemapReader("/haber/", SINCE)
    reader.feed(SM_OPEN + url_entry("/haber/yeni", NOW) + old)
    assert reader.done
    reader.feed(late + b"</urlset>")
    assert [e.url for e in reader.close()] == [BASE + "yeni"]


def test_truncated_body_keeps_the_entries_read_so_far() -> None:
    cut = PLAIN[: PLAIN.index(b"istanbul-trafik")]
    assert read(cut) == RECENT[:2]


@pytest.mark.parametrize(
    "body",
    [
        b"",
        b"not xml at all",
        b'<rss version="2.0"><channel/></rss>',
        b'<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></sitemapindex>',
    ],
    ids=["empty", "garbage", "rss", "index"],
)
def test_rejects_what_is_not_a_plain_sitemap(body: bytes) -> None:
    with pytest.raises(ValueError):
        read(body)


def test_rejects_entities_even_split_across_chunks() -> None:
    body = b'<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]>' + SM_OPEN + b"&a;</urlset>"
    split = body.index(b"<!ENTITY") + 3
    reader = PlainSitemapReader("/haber/", SINCE)
    with pytest.raises(ValueError, match="entities"):
        reader.feed(body[:split])
        reader.feed(body[split:])


def test_rejects_entities_fed_one_byte_at_a_time() -> None:
    body = b'<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]>' + SM_OPEN + b"&a;</urlset>"
    reader = PlainSitemapReader("/haber/", SINCE)
    with pytest.raises(ValueError, match="entities"):
        for i in range(len(body)):
            reader.feed(body[i : i + 1])


# ── FeedFetcher with an article_path ──────────────────────────────────────────────


async def test_fetch_stores_untitled_turkish_items_for_recent_article_pages() -> None:
    store = MemoryFetchStore()
    result = await fetcher(store, httpx.Response(200, content=PLAIN)).fetch_source(ANKA)

    assert (result.status, result.new_items) == (FetchStatus.OK, 3)
    assert [i.url for i in store.items.values()] == RECENT
    item = store.items[("anka", RECENT[0])]
    assert (item.guid, item.title, item.summary) == (RECENT[0], "", None)
    assert (item.language, item.country) == ("tr", "TR")


async def test_plain_sitemap_is_not_bound_by_the_feed_body_limit() -> None:
    # ankahaber.net's sitemap is ~12 MB, above MAX_BODY_BYTES.
    store = MemoryFetchStore()
    serve = httpx.Response(200, content=PLAIN)
    result = await fetcher(store, serve, max_body_bytes=256).fetch_source(ANKA)

    assert (result.status, result.new_items) == (FetchStatus.OK, 3)


async def test_reading_stops_once_the_cap_is_reached() -> None:
    def body() -> Iterable[bytes]:
        yield SM_OPEN
        for i in range(10_000):
            yield url_entry(f"/haber/{i}", NOW - timedelta(seconds=i))

    stream = Stream(body())
    store = MemoryFetchStore()
    result = await fetcher(store, httpx.Response(200, stream=stream)).fetch_source(ANKA)

    assert (result.status, result.new_items) == (FetchStatus.OK, 200)
    assert stream.sent == 201


async def test_oversized_body_is_cut_at_the_plain_sitemap_limit() -> None:
    # Never-ending non-article pages: reading stops at the byte limit, keeping what
    # was found before it.
    def body() -> Iterable[bytes]:
        yield SM_OPEN + url_entry("/haber/yeni", NOW)
        while True:
            yield url_entry("/kategori/gundem", NOW)

    stream = Stream(body())
    store = MemoryFetchStore()
    response = httpx.Response(200, stream=stream)
    result = await fetcher(store, response, max_plain_sitemap_bytes=4096).fetch_source(ANKA)

    assert (result.status, result.new_items) == (FetchStatus.OK, 1)
    assert stream.sent * len(url_entry("/kategori/gundem", NOW)) < 4096 * 2


async def test_not_a_plain_sitemap_is_a_parse_error() -> None:
    store = MemoryFetchStore()
    serve = httpx.Response(200, content=b'<rss version="2.0"><channel/></rss>')
    result = await fetcher(store, serve).fetch_source(ANKA)

    assert result.status is FetchStatus.PARSE_ERROR
    assert store.items == {}


async def test_without_article_path_a_plain_sitemap_still_yields_nothing() -> None:
    # Unchanged behaviour: the news-sitemap parser skips entries without news:news.
    store = MemoryFetchStore()
    source = Source(id="anka", feed_url=FEED_URL, country="TR", language="tr")
    result = await fetcher(store, httpx.Response(200, content=PLAIN)).fetch_source(source)

    assert (result.status, result.new_items) == (FetchStatus.OK, 0)
