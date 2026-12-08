"""Behaviour every FetchStore must have, run against MemoryFetchStore and PostgresFetchStore."""

import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
from psycopg_pool import AsyncConnectionPool

from worker.fetch import (
    FeedFetcher,
    FetchState,
    FetchStatus,
    FetchStore,
    MemoryFetchStore,
    RawItem,
    Source,
)
from worker.jobs import fetch_feeds
from worker.store import PostgresFetchStore

FEEDS = Path(__file__).parent / "fixtures" / "feeds"
NOW = datetime(2026, 12, 7, 20, 0, tzinfo=UTC)


@dataclass
class Backend:
    store: FetchStore
    pool: AsyncConnectionPool[Any] | None = None

    async def add_source(
        self, feed_url: str | None, country: str, language: str, interval: int = 30
    ) -> Source:
        source = Source(
            id=str(uuid.uuid4()),
            feed_url=feed_url or "",
            country=country,
            language=language,
            interval_minutes=interval,
        )
        if self.pool is None:
            assert isinstance(self.store, MemoryFetchStore)
            if feed_url:
                self.store.sources.append(source)
            return source
        async with self.pool.connection() as conn:
            await conn.execute(
                "INSERT INTO sources (id, name, url, feed_url, country, language,"
                " fetch_interval_minutes) VALUES (%s, %s, %s, %s, %s, %s, %s)",
                (source.id, source.id, f"https://{source.id}.example/", feed_url, country,
                 language, interval),
            )  # fmt: skip
        return source


@pytest.fixture(params=["memory", "postgres"])
def backend(request: pytest.FixtureRequest) -> Backend:
    if request.param == "memory":
        return Backend(MemoryFetchStore())
    pool: AsyncConnectionPool[Any] = request.getfixturevalue("pg_pool")
    return Backend(PostgresFetchStore(pool), pool)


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
    )
    await backend.store.save_state(source.id, first)
    assert await backend.store.get_state(source.id) == first

    second = FetchState(last_fetched_at=NOW, last_status=FetchStatus.OK)
    await backend.store.save_state(source.id, second)
    assert await backend.store.get_state(source.id) == second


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


async def test_refetch_stores_no_duplicates(backend: Backend) -> None:
    # A server without ETag support re-sends the full feed every time.
    source = await backend.add_source("https://haber.example.com.tr/atom.xml", "TR", "tr")
    body = (FEEDS / "tr_atom.xml").read_bytes()
    client = httpx.AsyncClient(
        transport=httpx.MockTransport(lambda r: httpx.Response(200, content=body))
    )
    fetcher = FeedFetcher(client, backend.store, clock=lambda: NOW)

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

    client = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    fetcher = FeedFetcher(client, backend.store, clock=lambda: NOW)

    summary = await fetch_feeds({"fetcher": fetcher})

    assert summary == {"fetched": 2, "failed": 0, "new_items": 4}
    assert later.feed_url not in requested
    assert await backend.store.get_state(later.id) == FetchState(
        next_fetch_at=NOW + timedelta(minutes=5)
    )
