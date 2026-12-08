"""Background job runner (arq on Redis).

Run with: `uv run arq worker.jobs.WorkerSettings`.
Pipeline jobs (extract, embed, score, cluster) are added here by later issues.
"""

from datetime import timedelta
from typing import Any, ClassVar

import httpx
from arq.connections import RedisSettings
from arq.cron import CronJob, cron
from psycopg_pool import AsyncConnectionPool

from worker.config import get_settings
from worker.fetch import FeedFetcher, FetchStatus
from worker.store import PostgresFetchStore

#: Sources are due every 15 minutes at the earliest, so checking every 5 is enough.
FETCH_EVERY_MINUTES = 5
HTTP_TIMEOUT = httpx.Timeout(20.0, connect=10.0)


async def ping(ctx: dict[str, Any]) -> str:
    """Placeholder job proving the runner is wired up."""
    return "pong"


async def fetch_feeds(ctx: dict[str, Any]) -> dict[str, int]:
    """Cron job: fetch every source whose next fetch time has come."""
    fetcher: FeedFetcher = ctx["fetcher"]
    sources = await fetcher.store.list_sources()
    results = await fetcher.fetch_due(sources)
    ok = (FetchStatus.OK, FetchStatus.NOT_MODIFIED)
    return {
        "fetched": len(results),
        "failed": sum(r.status not in ok for r in results),
        "new_items": sum(r.new_items for r in results),
    }


async def startup(ctx: dict[str, Any]) -> None:
    settings = get_settings()
    pool: AsyncConnectionPool[Any] = AsyncConnectionPool(
        settings.database_url, min_size=1, max_size=settings.fetch_concurrency, open=False
    )
    await pool.open()
    client = httpx.AsyncClient(timeout=HTTP_TIMEOUT, follow_redirects=True)
    ctx["pool"], ctx["http"] = pool, client
    # One fetcher for the life of the worker keeps its robots.txt cache warm.
    ctx["fetcher"] = FeedFetcher(
        client, PostgresFetchStore(pool), max_concurrency=settings.fetch_concurrency
    )


async def shutdown(ctx: dict[str, Any]) -> None:
    await ctx["http"].aclose()
    await ctx["pool"].close()


class WorkerSettings:
    functions: ClassVar[list[Any]] = [ping]
    cron_jobs: ClassVar[list[CronJob]] = [
        cron(
            fetch_feeds,
            minute=set(range(0, 60, FETCH_EVERY_MINUTES)),
            # Finish before the next run; sources cut off are still due next time.
            timeout=timedelta(minutes=FETCH_EVERY_MINUTES - 1),
            run_at_startup=True,
        )
    ]
    on_startup = startup
    on_shutdown = shutdown
    redis_settings = RedisSettings.from_dsn(get_settings().redis_url)
