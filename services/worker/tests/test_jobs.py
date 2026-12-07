import pytest

from worker.config import Settings
from worker.jobs import WorkerSettings, heartbeat, ping


async def test_ping_job_returns_pong() -> None:
    assert await ping({}) == "pong"


async def test_heartbeat_job_runs() -> None:
    await heartbeat({})


def test_worker_settings_register_jobs() -> None:
    assert ping in WorkerSettings.functions
    assert len(WorkerSettings.cron_jobs) == 1


def test_redis_url_comes_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("REDIS_URL", "redis://example:6380/2")
    assert Settings().redis_url == "redis://example:6380/2"
