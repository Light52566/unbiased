"""Behaviour every FetchStore and ArticleStore must have, run against the memory and
Postgres implementations, plus the fetch-then-extract job end to end."""

import uuid
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
from psycopg_pool import AsyncConnectionPool

from worker.config import Settings
from worker.extract import (
    Article,
    ArticleStore,
    Extractor,
    MemoryArticleStore,
    content_hash,
    summary_hash,
)
from worker.fetch import (
    FeedFetcher,
    FetchState,
    FetchStatus,
    FetchStore,
    MemoryFetchStore,
    RawItem,
    SkippedSitemap,
    Source,
)
from worker.jobs import MAX_EXTRACT_ATTEMPTS, extract_pending, fetch_feeds
from worker.score_step import SCORE_WINDOW
from worker.store import PostgresArticleStore, PostgresFetchStore, PostgresHeartbeatStore
from worker.topics import TopicFilter, load_topics, parse_skip_topics, topics_file

FIXTURES = Path(__file__).parent / "fixtures"
FEEDS = FIXTURES / "feeds"
NOW = datetime(2026, 12, 7, 20, 0, tzinfo=UTC)
TR_FEED = "https://haber.example.com.tr/atom.xml"
TR_PAGES = (
    "https://haber.example.com.tr/siyaset/butce-gorusmeleri",
    "https://haber.example.com.tr/ekonomi/faiz-karari",
)


@dataclass
class Backend:
    store: FetchStore
    articles: ArticleStore
    pool: AsyncConnectionPool[Any] | None = None

    async def add_source(
        self,
        feed_url: str | None,
        country: str,
        language: str,
        interval: int = 30,
        *,
        summary_only: bool = False,
        article_path: str | None = None,
    ) -> Source:
        source = Source(
            id=str(uuid.uuid4()),
            feed_url=feed_url or "",
            country=country,
            language=language,
            interval_minutes=interval,
            summary_only=summary_only,
            article_path=article_path,
        )
        if self.pool is None:
            assert isinstance(self.store, MemoryFetchStore)
            assert isinstance(self.articles, MemoryArticleStore)
            if summary_only:
                self.articles.summary_only_sources.add(source.id)
            if feed_url:
                self.store.sources.append(source)
            return source
        async with self.pool.connection() as conn:
            await conn.execute(
                "INSERT INTO sources (id, name, url, feed_url, country, language,"
                " fetch_interval_minutes, summary_only, article_path)"
                " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)",
                (source.id, source.id, f"https://{source.id}.example/", feed_url, country,
                 language, interval, summary_only, article_path),
            )  # fmt: skip
        return source

    async def set_fetched_at(self, raw: RawItem, fetched_at: datetime) -> None:
        """Pretend `raw` was fetched at `fetched_at`."""
        key = (raw.source_id, raw.guid)
        if self.pool is None:
            assert isinstance(self.store, MemoryFetchStore)
            self.store.fetched[key] = (fetched_at, self.store.fetched[key][1])
            return
        async with self.pool.connection() as conn:
            await conn.execute(
                "UPDATE raw_items SET fetched_at = %s WHERE source_id = %s AND guid = %s",
                (fetched_at, *key),
            )

    async def stored_texts(self) -> list[str | None]:
        """`text` of every stored article."""
        if self.pool is None:
            assert isinstance(self.articles, MemoryArticleStore)
            return [a.text for a in self.articles.by_url.values()]
        async with self.pool.connection() as conn:
            cur = await conn.execute("SELECT text FROM articles ORDER BY fetched_at, id")
            return [text for (text,) in await cur.fetchall()]

    async def stored_unscored_topics(self) -> dict[str, str | None]:
        """`unscored_topic` of every stored article, by URL."""
        if self.pool is None:
            assert isinstance(self.articles, MemoryArticleStore)
            return {a.url: a.unscored_topic for a in self.articles.by_url.values()}
        async with self.pool.connection() as conn:
            cur = await conn.execute("SELECT url, unscored_topic FROM articles")
            return dict(await cur.fetchall())

    async def stored_titles(self) -> list[str]:
        """`title` of every stored article."""
        if self.pool is None:
            assert isinstance(self.articles, MemoryArticleStore)
            return [a.title for a in self.articles.by_url.values()]
        async with self.pool.connection() as conn:
            cur = await conn.execute("SELECT title FROM articles ORDER BY fetched_at, id")
            return [title for (title,) in await cur.fetchall()]


@pytest.fixture(params=["memory", "postgres"])
def backend(request: pytest.FixtureRequest) -> Backend:
    if request.param == "memory":
        return Backend(MemoryFetchStore(), MemoryArticleStore())
    pool: AsyncConnectionPool[Any] = request.getfixturevalue("pg_pool")
    return Backend(PostgresFetchStore(pool), PostgresArticleStore(pool), pool)


async def public_resolve(host: str, port: int) -> list[str]:
    """Fake DNS: the *.example hosts have no real records."""
    return ["93.184.216.34"]


def job_context(backend: Backend, handle: Any) -> tuple[dict[str, Any], FeedFetcher]:
    client = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    fetcher = FeedFetcher(client, backend.store, clock=lambda: NOW, resolve=public_resolve)
    extractor = Extractor(client, backend.articles, allowed=fetcher.allowed, resolve=public_resolve)
    return {"fetcher": fetcher, "extractor": extractor}, fetcher


def article(source: Source, url: str, body: str, text: str | None = None) -> Article:
    return Article(
        source_id=source.id,
        url=url,
        title="Merkez Bankası faiz kararını açıkladı",
        summary="Politika faizi sabit tutuldu.",
        text=text,
        language="tr",
        country=source.country,
        published_at=NOW,
        content_hash=content_hash(body),
    )


def item(source: Source, guid: str, title: str = "Başlık", language: str = "tr") -> RawItem:
    return RawItem(
        source_id=source.id,
        guid=guid,
        url=f"https://haber.example.com.tr/{guid}",
        title=title,
        summary=None,
        language=language,
        country=source.country,
        published_at=NOW,
    )


async def test_unknown_source_has_no_state(backend: Backend) -> None:
    source = await backend.add_source("https://a.example/rss", "US", "en")
    assert await backend.store.get_state(source.id) is None


async def test_state_round_trips_and_is_overwritten(backend: Backend) -> None:
    source = await backend.add_source("https://a.example/rss", "US", "en")
    first = FetchState(
        etag='"v1"',
        last_modified="Mon, 07 Dec 2026 19:00:00 GMT",
        last_fetched_at=NOW,
        next_fetch_at=NOW + timedelta(minutes=30),
        last_status=FetchStatus.HTTP_ERROR,
        last_http_status=503,
        last_error="HTTP 503",
        consecutive_failures=2,
        skipped_sitemaps=(SkippedSitemap("https://a.example/tr/sitemap.xml", "HTTP 503"),),
    )
    await backend.store.save_state(source.id, first)
    assert await backend.store.get_state(source.id) == first

    second = FetchState(last_fetched_at=NOW, last_status=FetchStatus.OK)
    await backend.store.save_state(source.id, second)
    assert await backend.store.get_state(source.id) == second


async def fetch_outcomes(pool: AsyncConnectionPool[Any]) -> list[tuple[Any, ...]]:
    async with pool.connection() as conn:
        cur = await conn.execute(
            "SELECT day, source_id::text, status, count FROM fetch_outcomes"
            " ORDER BY day, source_id, status"
        )
        rows: list[tuple[Any, ...]] = await cur.fetchall()
        return rows


class RecordingHeartbeats:
    def __init__(self) -> None:
        self.jobs: list[str] = []

    async def beat(self, job: str) -> None:
        self.jobs.append(job)


async def test_fetch_job_records_a_heartbeat_only_when_it_finishes() -> None:
    backend = Backend(MemoryFetchStore(), MemoryArticleStore())
    await backend.add_source("https://haber.example.com.tr/rss", "TR", "tr")
    ctx, _ = job_context(backend, lambda request: httpx.Response(404))
    heartbeats = RecordingHeartbeats()
    ctx["heartbeats"] = heartbeats

    await fetch_feeds(ctx)
    assert heartbeats.jobs == ["fetch_feeds"]

    # A run that dies before the end proves nothing.
    del ctx["extractor"]
    with pytest.raises(KeyError):
        await fetch_feeds(ctx)
    assert heartbeats.jobs == ["fetch_feeds"]


async def test_heartbeats_upsert_one_row_per_job(pg_pool: Any) -> None:
    store = PostgresHeartbeatStore(pg_pool)
    await store.beat("fetch_feeds")
    await store.beat("fetch_feeds")
    async with pg_pool.connection() as conn:
        cur = await conn.execute(
            "SELECT job, now() - finished_at < interval '1 minute' FROM worker_heartbeats"
        )
        assert await cur.fetchall() == [("fetch_feeds", True)]


async def test_fetch_outcomes_are_counted_per_day_source_and_status(pg_pool: Any) -> None:
    backend = Backend(PostgresFetchStore(pg_pool), PostgresArticleStore(pg_pool), pg_pool)
    tr = await backend.add_source("https://haber.example.com.tr/rss", "TR", "tr")
    de = await backend.add_source("https://nachrichten.example.de/rss", "DE", "de")
    save = backend.store.save_state
    today, tomorrow = NOW.date(), NOW.date() + timedelta(days=1)

    await save(tr.id, FetchState(last_fetched_at=NOW, last_status=FetchStatus.OK))
    await save(tr.id, FetchState(last_fetched_at=NOW, last_status=FetchStatus.TIMEOUT))
    assert await fetch_outcomes(pg_pool) == [
        (today, tr.id, "ok", 1),
        (today, tr.id, "timeout", 1),
    ]

    # A repeat on the same day increments; another source or UTC day is its own row.
    await save(tr.id, FetchState(last_fetched_at=NOW, last_status=FetchStatus.OK))
    await save(de.id, FetchState(last_fetched_at=NOW, last_status=FetchStatus.OK))
    # 20:00 UTC + 4h is past midnight UTC: the next day.
    later = NOW + timedelta(hours=4)
    await save(tr.id, FetchState(last_fetched_at=later, last_status=FetchStatus.OK))
    # A state without a status (no fetch yet) counts nothing.
    await save(de.id, FetchState(next_fetch_at=NOW))
    assert sorted(await fetch_outcomes(pg_pool)) == sorted(
        [
            (today, tr.id, "ok", 2),
            (today, tr.id, "timeout", 1),
            (today, de.id, "ok", 1),
            (tomorrow, tr.id, "ok", 1),
        ]
    )

    # Deleting a source removes its outcomes.
    async with pg_pool.connection() as conn:
        await conn.execute("DELETE FROM sources WHERE id = %s", (tr.id,))
    assert await fetch_outcomes(pg_pool) == [(today, de.id, "ok", 1)]


WIRE_INDEX = "https://wire.example.com/news-sitemap-index.xml"
WIRE_EN = "https://wire.example.com/news-sitemap/en.xml"
WIRE_TR = "https://wire.example.com/news-sitemap/tr.xml"
WIRE_DOWN = "https://wire.example.com/news-sitemap/down.xml"
WIRE_INDEX_BODY = (
    '<?xml version="1.0" encoding="UTF-8"?>'
    '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
    + "".join(f"<sitemap><loc>{u}</loc></sitemap>" for u in (WIRE_EN, WIRE_TR, WIRE_DOWN))
    + "</sitemapindex>"
).encode()


async def test_skipped_child_sitemaps_are_stored_then_cleared(backend: Backend) -> None:
    source = await backend.add_source(WIRE_INDEX, "TR", "tr")
    tr_sitemap = (FEEDS / "tr_news_sitemap.xml").read_bytes()
    limit = 4096
    assert len(tr_sitemap) <= limit
    tr_oversized = tr_sitemap + b"<!-- " + b"x" * limit + b" -->"
    index_etag = '"v1"'
    children = {
        WIRE_EN: (200, (FEEDS / "en_news_sitemap.xml").read_bytes()),
        WIRE_TR: (200, tr_oversized),
        WIRE_DOWN: (503, b""),
    }

    def handle(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url == WIRE_INDEX:
            if request.headers.get("if-none-match") == index_etag:
                return httpx.Response(304)
            return httpx.Response(200, content=WIRE_INDEX_BODY, headers={"ETag": index_etag})
        status, body = children.get(url, (404, b""))
        return httpx.Response(status, content=body)

    client = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    fetcher = FeedFetcher(
        client, backend.store, clock=lambda: NOW, resolve=public_resolve, max_body_bytes=limit
    )

    # One child answers 503 and the Turkish one is too large; the English one is read.
    first = await fetcher.fetch_source(source)
    assert (first.status, first.new_items) == (FetchStatus.OK, 2)
    stored = await backend.store.get_state(source.id)
    assert stored is not None
    assert [s.url for s in stored.skipped_sitemaps] == [WIRE_TR, WIRE_DOWN]
    assert stored.skipped_sitemaps[0].reason == f"response larger than {limit} bytes"
    assert "503" in stored.skipped_sitemaps[1].reason

    # A 304 reads no children, so the last known skipped children are kept.
    unchanged = await fetcher.fetch_source(source)
    assert unchanged.status is FetchStatus.NOT_MODIFIED
    kept = await backend.store.get_state(source.id)
    assert kept is not None and kept.skipped_sitemaps == stored.skipped_sitemaps

    # Both children recover: the next fetch reads every child and clears the list.
    index_etag = '"v2"'
    children[WIRE_TR] = (200, tr_sitemap)
    children[WIRE_DOWN] = (200, tr_sitemap)
    second = await fetcher.fetch_source(source)
    assert (second.status, second.skipped_sitemaps) == (FetchStatus.OK, ())
    cleared = await backend.store.get_state(source.id)
    assert cleared is not None and cleared.skipped_sitemaps == ()
    pending = await backend.store.pending_items(100)
    assert any(raw.language == "tr" for raw, _ in pending)


async def test_add_items_counts_only_new_items(backend: Backend) -> None:
    source = await backend.add_source("https://haber.example.com.tr/atom", "TR", "tr")
    assert await backend.store.add_items([item(source, "1"), item(source, "2")]) == 2
    assert await backend.store.add_items([item(source, "2"), item(source, "3")]) == 1
    assert await backend.store.add_items([]) == 0


async def test_repeated_guid_within_one_feed_is_stored_once(backend: Backend) -> None:
    source = await backend.add_source("https://haber.example.com.tr/atom", "TR", "tr")
    assert await backend.store.add_items([item(source, "1"), item(source, "1")]) == 1


async def test_same_guid_from_two_sources_is_two_items(backend: Backend) -> None:
    a = await backend.add_source("https://a.example/rss", "US", "en")
    b = await backend.add_source("https://b.example/rss", "DE", "de")
    assert await backend.store.add_items([item(a, "1", language="en")]) == 1
    assert await backend.store.add_items([item(b, "1", "Haushalt", "de")]) == 1


async def test_list_sources_returns_only_sources_with_a_feed(backend: Backend) -> None:
    tr = await backend.add_source("https://haber.example.com.tr/atom", "TR", "tr", interval=15)
    await backend.add_source(None, "US", "en")
    assert await backend.store.list_sources() == [tr]


async def test_list_sources_skips_sources_switched_off(backend: Backend) -> None:
    if backend.pool is None:
        pytest.skip("the active flag lives in Postgres")
    on = await backend.add_source("https://haber.example.com.tr/atom", "TR", "tr")
    off = await backend.add_source("https://news.example.com/rss", "US", "en")
    async with backend.pool.connection() as conn:
        await conn.execute("UPDATE sources SET active = false WHERE id = %s", (off.id,))
    assert await backend.store.list_sources() == [on]


async def test_list_sources_skips_reader_sources_nobody_has(backend: Backend) -> None:
    if backend.pool is None:
        pytest.skip("the orphaned flag lives in Postgres")
    left = await backend.add_source("https://haber.example.com.tr/atom", "TR", "tr")
    free = await backend.add_source("https://nachrichten.example.de/rss", "DE", "de")
    async with backend.pool.connection() as conn:
        await conn.execute("UPDATE sources SET orphaned = true")
        await conn.execute("UPDATE sources SET in_free_plan = true WHERE id = %s", (free.id,))
    assert await backend.store.list_sources() == [free]
    async with backend.pool.connection() as conn:
        await conn.execute("UPDATE sources SET orphaned = false")
    assert await backend.store.list_sources() == [left, free]


async def test_refetch_stores_no_duplicates(backend: Backend) -> None:
    # A server without ETag support re-sends the full feed every time.
    source = await backend.add_source("https://haber.example.com.tr/atom.xml", "TR", "tr")
    body = (FEEDS / "tr_atom.xml").read_bytes()
    client = httpx.AsyncClient(
        transport=httpx.MockTransport(lambda r: httpx.Response(200, content=body))
    )
    fetcher = FeedFetcher(client, backend.store, clock=lambda: NOW, resolve=public_resolve)

    first = await fetcher.fetch_source(source)
    second = await fetcher.fetch_source(source)

    assert (first.status, first.new_items) == (FetchStatus.OK, 2)
    assert (second.status, second.new_items) == (FetchStatus.OK, 0)
    assert await backend.store.get_state(source.id) == second.state


async def test_fetch_job_fetches_only_due_sources(backend: Backend) -> None:
    due = await backend.add_source("https://news.example.com/rss.xml", "US", "en")
    never_fetched = await backend.add_source("https://haber.example.com.tr/atom.xml", "TR", "tr")
    later = await backend.add_source("https://later.example.com/rss.xml", "DE", "de")
    await backend.store.save_state(due.id, FetchState(next_fetch_at=NOW - timedelta(minutes=1)))
    await backend.store.save_state(later.id, FetchState(next_fetch_at=NOW + timedelta(minutes=5)))

    bodies = {
        due.feed_url: (FEEDS / "en_rss.xml").read_bytes(),
        never_fetched.feed_url: (FEEDS / "tr_atom.xml").read_bytes(),
    }
    requested: list[str] = []

    def handle(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        requested.append(url)
        return httpx.Response(200, content=bodies[url]) if url in bodies else httpx.Response(404)

    ctx, _ = job_context(backend, handle)

    summary = await fetch_feeds(ctx)

    # Article pages 404 here, so each item becomes an article from its feed summary.
    assert summary == {
        "fetched": 2,
        "failed": 0,
        "new_items": 4,
        "new_articles": 4,
        "duplicate_articles": 0,
        "extract_off_topic": 0,
        "extract_deferred": 0,
        "extract_untitled": 0,
        "extract_failed": 0,
    }
    assert later.feed_url not in requested
    assert await backend.store.get_state(later.id) == FetchState(
        next_fetch_at=NOW + timedelta(minutes=5)
    )


async def test_list_sources_reads_summary_only(backend: Backend) -> None:
    source = await backend.add_source(TR_FEED, "TR", "tr", summary_only=True)
    [listed] = await backend.store.list_sources()
    assert listed.summary_only
    assert listed == source


async def test_pending_items_until_marked_extracted(backend: Backend) -> None:
    source = await backend.add_source(TR_FEED, "TR", "tr", summary_only=True)
    first, second = item(source, "1"), item(source, "2")
    await backend.store.add_items([first, second])

    # Items from one feed share a fetch time, so their order is not defined.
    pending = await backend.store.pending_items(10)
    assert sorted(pending, key=lambda p: p[0].guid) == [(first, source), (second, source)]
    assert len(await backend.store.pending_items(1)) == 1
    await backend.store.mark_extracted(first)
    assert await backend.store.pending_items(10) == [(second, source)]


async def test_pending_items_take_turns_across_sources(backend: Backend) -> None:
    # A big feed fetched first must not fill the whole batch (#345): the beta's first
    # run extracted 100 items from one German source while 70 others waited.
    big = await backend.add_source("https://gross.example.de/rss", "DE", "de")
    small = await backend.add_source(TR_FEED, "TR", "tr")
    await backend.store.add_items([item(big, f"de-{n}", language="de") for n in range(5)])
    await backend.store.add_items([item(small, "tr-1")])

    pending = await backend.store.pending_items(2)
    assert sorted(source.id for _, source in pending) == sorted([big.id, small.id])
    everything = await backend.store.pending_items(10)
    assert len(everything) == 6
    assert {source.id for _, source in everything[:2]} == {big.id, small.id}


async def test_pending_items_follow_fetch_time_not_insert_order(backend: Backend) -> None:
    # The memory store used to keep insertion order (#348). With equal publish times,
    # the latest fetch goes first (#606).
    tr = await backend.add_source(TR_FEED, "TR", "tr")
    de = await backend.add_source("https://gross.example.de/rss", "DE", "de")
    tr_late, tr_early = item(tr, "faiz-karari"), item(tr, "butce-gorusmeleri")
    de_mid = item(de, "haushalt", "Haushaltsdebatte im Bundestag", "de")
    await backend.store.add_items([tr_late, tr_early])
    await backend.store.add_items([de_mid])
    for raw, minutes in ((tr_late, 3), (tr_early, 1), (de_mid, 2)):
        await backend.set_fetched_at(raw, NOW + timedelta(minutes=minutes))

    assert await backend.store.pending_items(10) == [(tr_late, tr), (de_mid, de), (tr_early, tr)]


async def test_pending_items_take_each_sources_newest_story_first(backend: Backend) -> None:
    # A backlog of old stories must not hold back new ones (#606): within a source and
    # within a turn, the latest published item goes first, whatever its fetch time.
    tr = await backend.add_source(TR_FEED, "TR", "tr")
    de = await backend.add_source("https://gross.example.de/rss", "DE", "de")
    tr_old = replace(
        item(tr, "eski", "Bütçe görüşmeleri başladı"), published_at=NOW - timedelta(hours=20)
    )
    tr_new = replace(
        item(tr, "yeni", "Faiz kararı açıklandı"), published_at=NOW - timedelta(hours=1)
    )
    de_mid = replace(
        item(de, "haushalt", "Haushaltsdebatte", "de"), published_at=NOW - timedelta(hours=5)
    )
    await backend.store.add_items([tr_old, tr_new, de_mid])
    # The old Turkish story was fetched last, so fetch order alone would pick it first.
    for raw, minutes in ((tr_new, 1), (de_mid, 2), (tr_old, 3)):
        await backend.set_fetched_at(raw, NOW + timedelta(minutes=minutes))

    assert await backend.store.pending_items(1) == [(tr_new, tr)]
    assert await backend.store.pending_items(10) == [(tr_new, tr), (de_mid, de), (tr_old, tr)]


async def test_pending_items_skip_stories_older_than_the_score_window(backend: Backend) -> None:
    # A story too old to be scored is marked extracted with no article (#606).
    source = await backend.add_source(TR_FEED, "TR", "tr")
    stale = replace(item(source, "eski", "Eski haber"), published_at=NOW - timedelta(days=3))
    fresh = replace(item(source, "yeni", "Yeni haber"), published_at=NOW - timedelta(days=1))
    await backend.store.add_items([stale, fresh])
    cutoff = NOW - timedelta(days=2)

    assert await backend.store.pending_items(10, published_after=cutoff) == [(fresh, source)]
    # The stale item is gone for good, even without a cutoff.
    assert await backend.store.pending_items(10) == [(fresh, source)]
    assert await backend.stored_texts() == []


async def test_extract_job_skips_stories_older_than_the_score_window(backend: Backend) -> None:
    source = await backend.add_source(TR_FEED, "TR", "tr")
    stale = replace(
        item(source, "1", "Eski haber"), published_at=NOW - SCORE_WINDOW - timedelta(minutes=1)
    )
    fresh = replace(
        item(source, "2", "Faiz kararı açıklandı"), published_at=NOW - timedelta(hours=1)
    )
    await backend.store.add_items([stale, fresh])
    ctx, _ = job_context(backend, flaky_tr_page([404]))

    summary = await extract_pending(backend.store, ctx["extractor"], now=NOW)

    assert (summary["new_articles"], summary["extract_failed"]) == (1, 0)
    assert len(await backend.stored_texts()) == 1
    assert await backend.store.pending_items(10) == []


async def test_deferred_items_are_skipped_in_the_round_robin(backend: Backend) -> None:
    big = await backend.add_source("https://gross.example.de/rss", "DE", "de")
    small = await backend.add_source(TR_FEED, "TR", "tr")
    first, second, third = (item(big, f"de-{n}", "Schlagzeile", "de") for n in range(3))
    tr_item = item(small, "tr-1", "Bütçe görüşmeleri başladı")
    await backend.store.add_items([first, second, third, tr_item])
    for minutes, raw in enumerate((first, second, third, tr_item)):
        await backend.set_fetched_at(raw, NOW + timedelta(minutes=minutes))

    await backend.store.defer_extract(third, timedelta(hours=1))

    # The deferred item gives up its turn: the big source's next item takes it.
    assert await backend.store.pending_items(10) == [
        (tr_item, small),
        (second, big),
        (first, big),
    ]


async def test_same_content_hash_or_url_returns_existing_article(backend: Backend) -> None:
    a = await backend.add_source("https://a.example.com.tr/rss", "TR", "tr")
    b = await backend.add_source("https://b.example.com.tr/rss", "TR", "tr")
    body = "Merkez Bankası politika faizini yüzde 40'ta sabit tuttu."
    stored = article(a, "https://a.example.com.tr/ekonomi/faiz", body, text=body)

    assert await backend.articles.add(stored) is None
    # Same story syndicated under another URL: same content hash.
    same_hash = article(b, "https://b.example.com.tr/faiz-karari", body, text=body)
    assert await backend.articles.add(same_hash) == stored
    # Same page with different text (e.g. edited after publication): same URL.
    same_url = article(b, stored.url, "Güncellendi: " + body, text="Güncellendi: " + body)
    assert await backend.articles.add(same_url) == stored
    assert await backend.stored_texts() == [body]


def summary_article(source: Source, url: str) -> Article:
    """`article` as stored without text: its hash is the source-scoped summary hash."""
    stored = article(source, url, "", text=None)
    return replace(stored, content_hash=summary_hash(stored))


async def test_same_title_and_summary_from_two_sources_are_not_collapsed(
    backend: Backend,
) -> None:
    a = await backend.add_source("https://a.example.com.tr/rss", "TR", "tr")
    b = await backend.add_source("https://b.example.com.tr/rss", "TR", "tr")

    assert await backend.articles.add(summary_article(a, "https://a.example.com.tr/faiz")) is None
    assert await backend.articles.add(summary_article(b, "https://b.example.com.tr/faiz")) is None
    assert await backend.stored_texts() == [None, None]


@pytest.mark.parametrize(
    "url",
    [TR_PAGES[1], TR_PAGES[1] + "-guncel"],
    ids=["same-url", "new-canonical-url"],
)
async def test_full_text_upgrades_the_text_less_article(backend: Backend, url: str) -> None:
    source = await backend.add_source(TR_FEED, "TR", "tr")
    stored = summary_article(source, TR_PAGES[1])
    assert await backend.articles.add(stored) is None
    body = "Merkez Bankası politika faizini yüzde 40'ta sabit tuttu."

    upgraded = await backend.articles.add(article(source, url, body, text=body))

    assert upgraded == replace(stored, text=body, content_hash=content_hash(body))
    assert await backend.stored_texts() == [body]
    # And the upgraded row now dedupes by its text hash.
    other = await backend.add_source("https://b.example.com.tr/rss", "TR", "tr")
    assert await backend.articles.add(article(other, TR_PAGES[0], body, text=body)) == upgraded


async def test_upgrade_is_skipped_when_another_article_has_the_text(backend: Backend) -> None:
    a = await backend.add_source("https://a.example.com.tr/rss", "TR", "tr")
    b = await backend.add_source(TR_FEED, "TR", "tr")
    body = "Merkez Bankası politika faizini yüzde 40'ta sabit tuttu."
    wire = article(a, "https://a.example.com.tr/faiz", body, text=body)
    assert await backend.articles.add(wire) is None
    text_less = summary_article(b, TR_PAGES[1])
    assert await backend.articles.add(text_less) is None

    # The text hash is taken, so the row is left as it is; the URL match is preferred.
    assert await backend.articles.add(article(b, TR_PAGES[1], body, text=body)) == text_less
    syndicated = article(b, TR_PAGES[0], body, text=body)
    assert await backend.articles.add(syndicated) == wire
    assert sorted(await backend.stored_texts(), key=str) == [body, None]


async def test_text_less_article_of_another_source_is_not_upgraded(backend: Backend) -> None:
    a = await backend.add_source("https://a.example.com.tr/rss", "TR", "tr")
    b = await backend.add_source(TR_FEED, "TR", "tr")
    assert await backend.articles.add(summary_article(a, TR_PAGES[1])) is None
    body = "Merkez Bankası politika faizini yüzde 40'ta sabit tuttu."

    # Same URL but another source: a plain URL duplicate, the text-less row is kept.
    assert await backend.articles.add(article(b, TR_PAGES[1], body, text=body)) == summary_article(
        a, TR_PAGES[1]
    )
    assert await backend.stored_texts() == [None]


async def test_text_less_article_of_summary_only_source_is_not_upgraded(
    backend: Backend,
) -> None:
    source = await backend.add_source(TR_FEED, "TR", "tr", summary_only=True)
    stored = summary_article(source, TR_PAGES[1])
    assert await backend.articles.add(stored) is None
    body = "Merkez Bankası politika faizini yüzde 40'ta sabit tuttu."

    # Text never belongs to a summary-only source: the stored row is kept as it is.
    assert await backend.articles.add(article(source, TR_PAGES[1], body, text=body)) == stored
    assert await backend.stored_texts() == [None]


async def test_postgres_store_drops_text_of_summary_only_source(pg_pool: Any) -> None:
    backend = Backend(PostgresFetchStore(pg_pool), PostgresArticleStore(pg_pool), pg_pool)
    source = await backend.add_source(TR_FEED, "TR", "tr", summary_only=True)
    body = "Genel Kurul'da görüşmeler gece yarısına kadar sürecek."

    assert await backend.articles.add(article(source, TR_PAGES[0], body, text=body)) is None
    assert await backend.stored_texts() == [None]


def serve_tr(requested: list[str]) -> Any:
    """Serves the Turkish feed, and the same Turkish article page for both of its items."""

    def handle(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        requested.append(url)
        if url == TR_FEED:
            return httpx.Response(200, content=(FEEDS / "tr_atom.xml").read_bytes())
        if url in TR_PAGES:
            return httpx.Response(200, content=(FIXTURES / "pages" / "tr_butce.html").read_bytes())
        return httpx.Response(404)

    return handle


async def test_fetch_job_extracts_turkish_articles_once(backend: Backend) -> None:
    await backend.add_source(TR_FEED, "TR", "tr")
    requested: list[str] = []
    ctx, _ = job_context(backend, serve_tr(requested))

    first = await fetch_feeds(ctx)

    # Both items lead to the same page text, so the second is a duplicate by hash.
    assert (first["new_items"], first["new_articles"], first["duplicate_articles"]) == (2, 1, 1)
    [text] = await backend.stored_texts()
    assert text is not None
    assert "bütçe" in text.casefold()
    assert await backend.store.pending_items(10) == []

    # Nothing left to extract on the next run.
    for key in ("fetched", "new_items", "new_articles", "duplicate_articles"):
        assert (await fetch_feeds(ctx))[key] == 0


PLAIN_FEED = "https://ajans.example.com.tr/sitemap/1.xml"
PLAIN_PAGE = "https://ajans.example.com.tr/haber/meclis-butce-gorusmeleri-123"


async def test_plain_sitemap_source_gets_titles_from_its_pages(backend: Backend) -> None:
    # #589: only `/haber/` pages within the window; the sitemap has no titles. The two
    # other recent pages 404 here, so with no title they are dropped, not stored.
    source = await backend.add_source(PLAIN_FEED, "TR", "tr", article_path="/haber/")
    assert await backend.store.list_sources() == [source]

    def handle(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url == PLAIN_FEED:
            return httpx.Response(200, content=(FEEDS / "tr_plain_sitemap.xml").read_bytes())
        if url == PLAIN_PAGE:
            return httpx.Response(200, content=(FIXTURES / "pages" / "tr_butce.html").read_bytes())
        return httpx.Response(404)

    ctx, _ = job_context(backend, handle)
    summary = await fetch_feeds(ctx)

    assert (summary["new_items"], summary["new_articles"], summary["extract_untitled"]) == (3, 1, 2)
    assert await backend.stored_titles() == ["Meclis'te bütçe görüşmeleri başladı"]
    assert await backend.store.pending_items(10) == []


def flaky_tr_page(statuses: list[int]) -> Any:
    """Serves the Turkish article page with each status in turn, then 200."""

    def handle(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/robots.txt":
            return httpx.Response(404)  # no robots.txt: everything is allowed
        status = statuses.pop(0) if statuses else 200
        if status != 200:
            return httpx.Response(status)
        return httpx.Response(200, content=(FIXTURES / "pages" / "tr_butce.html").read_bytes())

    return handle


async def test_transient_page_failure_defers_the_item(backend: Backend) -> None:
    source = await backend.add_source(TR_FEED, "TR", "tr")
    await backend.store.add_items([item(source, "1")])
    ctx, _ = job_context(backend, flaky_tr_page([503]))

    summary = await extract_pending(
        backend.store, ctx["extractor"], retry_delay=timedelta(hours=1), now=NOW
    )

    assert (summary["extract_deferred"], summary["new_articles"]) == (1, 0)
    assert await backend.stored_texts() == []
    # Not due again until the delay has passed.
    assert await backend.store.pending_items(10) == []


async def test_deferred_item_gets_its_text_on_retry(backend: Backend) -> None:
    source = await backend.add_source(TR_FEED, "TR", "tr")
    raw = item(source, "1")
    await backend.store.add_items([raw])
    ctx, _ = job_context(backend, flaky_tr_page([503, 429]))

    for _ in range(2):
        summary = await extract_pending(
            backend.store, ctx["extractor"], retry_delay=timedelta(), now=NOW
        )
        assert summary["extract_deferred"] == 1
    assert await backend.store.pending_items(10) == [(replace(raw, extract_attempts=2), source)]

    summary = await extract_pending(
        backend.store, ctx["extractor"], retry_delay=timedelta(), now=NOW
    )

    assert summary["new_articles"] == 1
    [text] = await backend.stored_texts()
    assert text is not None
    assert "bütçe" in text.casefold()
    assert await backend.store.pending_items(10) == []


async def test_last_attempt_keeps_the_summary(backend: Backend) -> None:
    source = await backend.add_source(TR_FEED, "TR", "tr")
    await backend.store.add_items([item(source, "1")])
    ctx, _ = job_context(backend, flaky_tr_page([503] * 10))

    runs = [
        await extract_pending(backend.store, ctx["extractor"], retry_delay=timedelta(), now=NOW)
        for _ in range(MAX_EXTRACT_ATTEMPTS)
    ]

    assert [r["extract_deferred"] for r in runs] == [1] * (MAX_EXTRACT_ATTEMPTS - 1) + [0]
    assert runs[-1]["new_articles"] == 1
    assert await backend.stored_texts() == [None]
    assert await backend.store.pending_items(10) == []


async def test_categories_round_trip(backend: Backend) -> None:
    source = await backend.add_source(TR_FEED, "TR", "tr")
    raw = replace(item(source, "1"), categories=("Spor", "Futbol, Süper Lig"))
    await backend.store.add_items([raw, item(source, "2")])

    pending = dict((i.guid, i) for i, _ in await backend.store.pending_items(10))

    assert pending["1"].categories == ("Spor", "Futbol, Süper Lig")
    assert pending["2"].categories == ()


async def test_off_topic_items_are_dropped_without_a_page_fetch(backend: Backend) -> None:
    source = await backend.add_source(TR_FEED, "TR", "tr")
    sports = replace(item(source, "spor/derbi"), guid="1")
    gossip = replace(item(source, "haber/unlu-cift"), guid="2", categories=("Magazin",))
    politics = replace(item(source, "siyaset/eski-sporcu-aday"), guid="3")
    await backend.store.add_items([sports, gossip, politics])
    requested: list[str] = []
    serve = flaky_tr_page([])

    def handle(request: httpx.Request) -> httpx.Response:
        requested.append(request.url.path)
        response: httpx.Response = serve(request)
        return response

    ctx, _ = job_context(backend, handle)
    topics = TopicFilter.build(load_topics(topics_file()), ["sports", "magazine", "horoscope"])

    summary = await extract_pending(backend.store, ctx["extractor"], topics=topics, now=NOW)

    assert (summary["extract_off_topic"], summary["new_articles"]) == (2, 1)
    assert len(await backend.stored_texts()) == 1
    assert [p for p in requested if p != "/robots.txt"] == ["/siyaset/eski-sporcu-aday"]
    # Dropped items are done: not offered again.
    assert await backend.store.pending_items(10) == []


async def test_sports_items_are_stored_unscored_by_default(backend: Backend) -> None:
    # #846: with the default settings a Turkish sports story is kept, marked unscored;
    # a celebrity one is still dropped.
    source = await backend.add_source(TR_FEED, "TR", "tr")
    sports = replace(item(source, "spor/futbol/derbi", "Derbide kazanan çıkmadı"), guid="1")
    by_category = replace(item(source, "haber/milli-takim", "Milli takım kadrosu açıklandı"),
                          guid="2", categories=("Spor",))  # fmt: skip
    gossip = replace(item(source, "haber/unlu-cift"), guid="3", categories=("Magazin",))
    politics = replace(item(source, "siyaset/eski-sporcu-aday"), guid="4")
    await backend.store.add_items([sports, by_category, gossip, politics])
    pages = flaky_tr_page([])

    def handle(request: httpx.Request) -> httpx.Response:
        # The sports pages are gone, so those stories keep their feed title and summary.
        if request.url.path.startswith(("/spor/", "/haber/")):
            return httpx.Response(404)
        response: httpx.Response = pages(request)
        return response

    ctx, _ = job_context(backend, handle)
    settings = Settings()
    known = load_topics(topics_file())
    skip = TopicFilter.build(known, parse_skip_topics(settings.skip_topics))
    unscored = TopicFilter.build(known, parse_skip_topics(settings.unscored_topics))

    summary = await extract_pending(
        backend.store, ctx["extractor"], topics=skip, unscored=unscored, now=NOW
    )

    assert (summary["extract_off_topic"], summary["new_articles"]) == (1, 3)
    assert await backend.stored_unscored_topics() == {
        "https://haber.example.com.tr/spor/futbol/derbi": "sports",
        "https://haber.example.com.tr/haber/milli-takim": "sports",
        "https://haber.example.com.tr/siyaset/eski-sporcu-aday": None,
    }
    assert await backend.store.pending_items(10) == []


def tr_page_behind_robots(robots: list[int | str | None]) -> Any:
    """Serves the Turkish article page; robots.txt answers with each of `robots` in turn
    (a status, a 200 body, or None for a timeout), then 404 (everything allowed)."""

    def handle(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/robots.txt":
            answer = robots.pop(0) if robots else 404
            if answer is None:
                raise httpx.ReadTimeout("timed out", request=request)
            if isinstance(answer, str):
                return httpx.Response(200, text=answer)
            return httpx.Response(answer)
        return httpx.Response(200, content=(FIXTURES / "pages" / "tr_butce.html").read_bytes())

    return handle


@pytest.mark.parametrize("robots", [503, None], ids=["5xx", "timeout"])
async def test_unreachable_robots_defers_then_gets_the_text(
    backend: Backend, robots: int | None
) -> None:
    source = await backend.add_source(TR_FEED, "TR", "tr")
    await backend.store.add_items([item(source, "1")])
    ctx, _ = job_context(backend, tr_page_behind_robots([robots]))

    first = await extract_pending(backend.store, ctx["extractor"], retry_delay=timedelta(), now=NOW)
    assert (first["extract_deferred"], first["new_articles"]) == (1, 0)
    assert await backend.stored_texts() == []

    second = await extract_pending(
        backend.store, ctx["extractor"], retry_delay=timedelta(), now=NOW
    )
    assert second["new_articles"] == 1
    [text] = await backend.stored_texts()
    assert text is not None
    assert "bütçe" in text.casefold()


async def test_robots_disallow_keeps_the_summary_without_retry(backend: Backend) -> None:
    source = await backend.add_source(TR_FEED, "TR", "tr")
    await backend.store.add_items([item(source, "1")])
    ctx, _ = job_context(backend, tr_page_behind_robots(["User-agent: *\nDisallow: /\n"]))

    summary = await extract_pending(
        backend.store, ctx["extractor"], retry_delay=timedelta(), now=NOW
    )

    assert (summary["new_articles"], summary["extract_deferred"]) == (1, 0)
    assert await backend.stored_texts() == [None]
    assert await backend.store.pending_items(10) == []


async def test_unreachable_robots_keeps_the_summary_on_the_last_attempt(
    backend: Backend,
) -> None:
    source = await backend.add_source(TR_FEED, "TR", "tr")
    await backend.store.add_items([item(source, "1")])
    ctx, _ = job_context(backend, tr_page_behind_robots([503] * 10))

    runs = [
        await extract_pending(backend.store, ctx["extractor"], retry_delay=timedelta(), now=NOW)
        for _ in range(MAX_EXTRACT_ATTEMPTS)
    ]

    assert [r["extract_deferred"] for r in runs] == [1] * (MAX_EXTRACT_ATTEMPTS - 1) + [0]
    assert runs[-1]["new_articles"] == 1
    assert await backend.stored_texts() == [None]
    assert await backend.store.pending_items(10) == []


async def test_missing_page_is_extracted_without_retry(backend: Backend) -> None:
    source = await backend.add_source(TR_FEED, "TR", "tr")
    await backend.store.add_items(
        [item(source, "1", "Bütçe görüşmeleri başladı"), item(source, "2", "Faiz kararı açıklandı")]
    )
    ctx, _ = job_context(backend, flaky_tr_page([404, 410]))

    summary = await extract_pending(
        backend.store, ctx["extractor"], retry_delay=timedelta(), now=NOW
    )

    assert (summary["new_articles"], summary["extract_deferred"]) == (2, 0)
    assert await backend.stored_texts() == [None, None]
    assert await backend.store.pending_items(10) == []


async def test_fetch_job_stores_no_text_for_summary_only_source(backend: Backend) -> None:
    await backend.add_source(TR_FEED, "TR", "tr", summary_only=True)
    requested: list[str] = []
    ctx, _ = job_context(backend, serve_tr(requested))

    summary = await fetch_feeds(ctx)

    assert summary["new_articles"] == 2
    assert not set(TR_PAGES) & set(requested)
    assert await backend.stored_texts() == [None, None]


TR_OLD_FEED = "http://haber.example.com.tr/atom.xml"


async def test_move_feed_changes_the_feed_url(backend: Backend) -> None:
    source = await backend.add_source(TR_OLD_FEED, "TR", "tr")
    assert await backend.store.move_feed(source.id, TR_OLD_FEED, TR_FEED)
    assert await backend.store.list_sources() == [replace(source, feed_url=TR_FEED)]


async def test_move_feed_to_a_url_another_source_has_changes_nothing(backend: Backend) -> None:
    # Feed URLs are unique (#152, #153).
    source = await backend.add_source(TR_OLD_FEED, "TR", "tr")
    other = await backend.add_source(TR_FEED, "TR", "tr")
    assert not await backend.store.move_feed(source.id, TR_OLD_FEED, TR_FEED)
    assert await backend.store.list_sources() == [source, other]


async def test_move_feed_from_a_stale_url_changes_nothing(backend: Backend) -> None:
    source = await backend.add_source(TR_OLD_FEED, "TR", "tr")
    assert not await backend.store.move_feed(source.id, "http://eski.example.com.tr/rss", TR_FEED)
    assert await backend.store.list_sources() == [source]
