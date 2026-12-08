import pytest

from worker.config import Settings
from worker.jobs import FETCH_EVERY_MINUTES, WorkerSettings, fetch_feeds, ping


async def test_ping_job_returns_pong() -> None:
    assert await ping({}) == "pong"


def test_worker_settings_register_jobs() -> None:
    assert ping in WorkerSettings.functions
    [job] = WorkerSettings.cron_jobs
    assert job.coroutine is fetch_feeds
    assert job.minute == set(range(0, 60, FETCH_EVERY_MINUTES))
    assert job.run_at_startup


def test_redis_url_comes_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("REDIS_URL", "redis://example:6380/2")
    assert Settings().redis_url == "redis://example:6380/2"


def test_fetch_concurrency_comes_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FETCH_CONCURRENCY", "4")
    assert Settings().fetch_concurrency == 4
    monkeypatch.setenv("FETCH_CONCURRENCY", "0")
    with pytest.raises(ValueError):
        Settings()
