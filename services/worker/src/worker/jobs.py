"""Background job runner (arq on Redis).

Run with: `uv run arq worker.jobs.WorkerSettings`.
Pipeline jobs (fetch, extract, embed, score, cluster) are added here by later issues.
"""

from typing import Any, ClassVar

from arq.connections import RedisSettings
from arq.cron import CronJob, cron

from worker.config import get_settings


async def ping(ctx: dict[str, Any]) -> str:
    """Placeholder job proving the runner is wired up."""
    return "pong"


async def heartbeat(ctx: dict[str, Any]) -> None:
    """Placeholder cron job; replaced by the fetch schedule in a later issue."""


class WorkerSettings:
    functions: ClassVar[list[Any]] = [ping]
    cron_jobs: ClassVar[list[CronJob]] = [cron(heartbeat, second=0)]
    redis_settings = RedisSettings.from_dsn(get_settings().redis_url)
