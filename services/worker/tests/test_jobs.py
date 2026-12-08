import pytest

from worker.config import Settings
from worker.jobs import FETCH_EVERY_MINUTES, WorkerSettings, embed_articles, fetch_feeds, ping


async def test_ping_job_returns_pong() -> None:
    assert await ping({}) == "pong"


def test_worker_settings_register_jobs() -> None:
    assert ping in WorkerSettings.functions
    fetch, embed = WorkerSettings.cron_jobs
    assert fetch.coroutine is fetch_feeds
    assert fetch.minute == set(range(0, 60, FETCH_EVERY_MINUTES))
    assert fetch.run_at_startup
    assert embed.coroutine is embed_articles
    assert embed.minute == set(range(2, 60, FETCH_EVERY_MINUTES))


async def test_embed_job_skips_without_an_embedder() -> None:
    assert await embed_articles({"embedder": None}) == {"embedded": 0}


def test_redis_url_comes_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("REDIS_URL", "redis://example:6380/2")
    assert Settings().redis_url == "redis://example:6380/2"


def test_fetch_concurrency_comes_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FETCH_CONCURRENCY", "4")
    assert Settings().fetch_concurrency == 4
    monkeypatch.setenv("FETCH_CONCURRENCY", "0")
    with pytest.raises(ValueError):
        Settings()
