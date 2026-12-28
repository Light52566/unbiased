from collections.abc import Awaitable, Callable, Iterable
from datetime import UTC, datetime

import httpcore
import pytest

from worker.config import Settings
from worker.fetch import FeedFetcher, FetchStatus, MemoryFetchStore, Source
from worker.jobs import (
    BATCH_MINUTES,
    FETCH_EVERY_MINUTES,
    MERGE_HOUR_UTC,
    MERGE_MINUTE,
    PRUNE_MINUTE,
    WorkerSettings,
    categorise_articles,
    cluster_articles,
    delete_quiet_events,
    embed_articles,
    fetch_feeds,
    guarded_client,
    merge_open_events,
    ping,
    run_custom_batches,
    score_articles,
)

NOW = datetime(2026, 12, 9, 8, 0, tzinfo=UTC)
TR = Source(
    id="tr-gundem",
    feed_url="https://haber.örnek.com.tr/rss/gündem.xml",
    language="tr",
    country="TR",
    interval_minutes=15,
)
ARTICLE = "https://haber.örnek.com.tr/gündem/seçim-sonuçları-açıklandı"
_ROBOTS_BODY = "# Gündem botları\nUser-agent: *\nAllow: /\n".encode()
ROBOTS = (
    b"HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\n"
    + f"Content-Length: {len(_ROBOTS_BODY)}\r\nConnection: close\r\n\r\n".encode()
    + _ROBOTS_BODY
)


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


def rebinds_after(public_lookups: int) -> Callable[[str, int], Awaitable[list[str]]]:
    """A short-TTL host: public for the first lookups, then a private address."""
    lookups = 0

    async def resolve(host: str, port: int) -> list[str]:
        nonlocal lookups
        lookups += 1
        return ["93.184.216.34"] if lookups <= public_lookups else ["10.0.0.7"]

    return resolve


def fetcher_on(
    backend: RecordingBackend, resolve: Callable[[str, int], Awaitable[list[str]]]
) -> FeedFetcher:
    client = guarded_client(resolve, backend=backend)
    return FeedFetcher(client, MemoryFetchStore(), clock=lambda: NOW, resolve=resolve)


async def test_guarded_client_reads_turkish_robots_from_the_checked_address() -> None:
    backend = RecordingBackend(ROBOTS)
    fetcher = fetcher_on(backend, rebinds_after(1_000))
    assert await fetcher.allowed(ARTICLE)
    assert backend.connected == ["93.184.216.34"]


async def test_robots_rebinding_to_a_private_address_is_refused_at_connect_time() -> None:
    # Lookup 1 is `check_public_url`; lookup 2, at connect time, answers privately.
    backend = RecordingBackend(ROBOTS)
    fetcher = fetcher_on(backend, rebinds_after(1))
    assert not await fetcher.allowed(ARTICLE)
    assert backend.connected == []


async def test_feed_rebinding_to_a_private_address_is_a_blocked_fetch() -> None:
    # Public for the feed check, the robots.txt check and its connection; private when
    # the feed itself connects (robots.txt closed its connection, so a new one opens).
    backend = RecordingBackend(ROBOTS)
    fetcher = fetcher_on(backend, rebinds_after(3))
    result = await fetcher.fetch_source(TR)
    assert result.status is FetchStatus.NETWORK_ERROR
    assert result.state.last_error is not None
    assert result.state.last_error.startswith("blocked:")
    assert "10.0.0.7" in result.state.last_error
    assert backend.connected == ["93.184.216.34"]


async def test_ping_job_returns_pong() -> None:
    assert await ping({}) == "pong"


def test_worker_settings_register_jobs() -> None:
    assert ping in WorkerSettings.functions
    fetch, embed, score, cluster, categorise, merge, prune, batches = WorkerSettings.cron_jobs
    assert batches.coroutine is run_custom_batches
    assert batches.minute == BATCH_MINUTES
    assert not BATCH_MINUTES & {MERGE_MINUTE, PRUNE_MINUTE}
    assert all(m % FETCH_EVERY_MINUTES not in (0, 2, 3, 4) for m in BATCH_MINUTES)
    assert merge.coroutine is merge_open_events
    assert (merge.hour, merge.minute) == ({MERGE_HOUR_UTC}, {MERGE_MINUTE})
    assert MERGE_MINUTE % FETCH_EVERY_MINUTES != 0  # not in a 5-minute job's slot
    assert prune.coroutine is delete_quiet_events
    assert (prune.hour, prune.minute) == ({MERGE_HOUR_UTC}, {PRUNE_MINUTE})
    assert PRUNE_MINUTE > MERGE_MINUTE  # after the merge
    assert PRUNE_MINUTE % FETCH_EVERY_MINUTES not in (0, 2, 3, 4)  # free of 5-minute jobs
    assert cluster.coroutine is cluster_articles
    assert categorise.coroutine is categorise_articles
    assert (categorise.minute, categorise.second) == (cluster.minute, 30)
    assert cluster.minute == set(range(4, 60, FETCH_EVERY_MINUTES))
    assert score.coroutine is score_articles
    assert score.minute == set(range(3, 60, FETCH_EVERY_MINUTES))
    assert fetch.coroutine is fetch_feeds
    assert fetch.minute == set(range(0, 60, FETCH_EVERY_MINUTES))
    assert fetch.run_at_startup
    assert embed.coroutine is embed_articles
    assert embed.minute == set(range(2, 60, FETCH_EVERY_MINUTES))


async def test_embed_job_skips_without_an_embedder() -> None:
    assert await embed_articles({"embedder": None}) == {"embedded": 0, "failed": 0, "gave_up": 0}


def test_redis_url_comes_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("REDIS_URL", "redis://example:6380/2")
    assert Settings().redis_url == "redis://example:6380/2"


def test_fetch_concurrency_comes_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FETCH_CONCURRENCY", "4")
    assert Settings().fetch_concurrency == 4
    monkeypatch.setenv("FETCH_CONCURRENCY", "0")
    with pytest.raises(ValueError):
        Settings()


def test_cluster_threshold_comes_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    assert Settings().cluster_similarity_threshold == 0.70
    monkeypatch.setenv("CLUSTER_SIMILARITY_THRESHOLD", "0.8")
    assert Settings().cluster_similarity_threshold == 0.8
    for bad in ("0", "1.5"):
        monkeypatch.setenv("CLUSTER_SIMILARITY_THRESHOLD", bad)
        with pytest.raises(ValueError):
            Settings()
