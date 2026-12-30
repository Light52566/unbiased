"""Error tracking (Sentry) for the worker's HTTP server and its job runner.

Off unless SENTRY_DSN is set. Every event carries the release (APP_VERSION, the image's
git sha) and a `commit` tag, so an error can be traced to the build that threw it. The
FastAPI and arq integrations turn on by themselves: unhandled errors in a request or a job
are reported. No user info, headers, bodies, query strings, local variables or job
arguments are sent, because they can hold article text or a reader's snippet.

`check_in` reports to one Sentry cron monitor after each successful `fetch_feeds` run
(#960): `ok` when the API's `/health/ready` (and so the database) answers 200, else `error`.
A worker that stopped sends nothing, which Sentry reports as missed.
"""

import logging
import os
from collections.abc import Mapping
from typing import Any

import httpx
import sentry_sdk
from sentry_sdk.crons import capture_checkin

from worker import __version__

log = logging.getLogger(__name__)

#: The only cron monitor (the Sentry plan includes one): worker, API and database.
CRON_MONITOR_SLUG = "unbiased-jobs"
#: Created or updated by each check-in. Sentry opens an issue only after
#: `failure_issue_threshold` missed or failed check-ins in a row (15 minutes), so a
#: deploy that restarts the worker or the API doesn't raise an alert.
MONITOR_CONFIG: dict[str, Any] = {
    "schedule": {"type": "crontab", "value": "*/5 * * * *"},
    "timezone": "UTC",
    "checkin_margin": 5,
    "max_runtime": 5,
    "failure_issue_threshold": 3,
    "recovery_threshold": 1,
}
#: The API check must finish well inside the 5-minute schedule.
READY_TIMEOUT = httpx.Timeout(5.0)


def release(env: Mapping[str, str] | None = None) -> str:
    """APP_VERSION (set in the image, e.g. the git sha), else the package version."""
    values = os.environ if env is None else env
    return values.get("APP_VERSION", "").strip() or __version__


def init_monitoring(
    service: str,
    *,
    env: Mapping[str, str] | None = None,
    transport: Any = None,
) -> bool:
    """Starts Sentry when SENTRY_DSN is set. Returns whether it started."""
    values = os.environ if env is None else env
    dsn = values.get("SENTRY_DSN", "").strip()
    if not dsn:
        return False
    version = release(values)
    sentry_sdk.init(
        dsn=dsn,
        release=version,
        environment=values.get("SENTRY_ENVIRONMENT", "").strip() or "production",
        # Errors only: no performance tracing.
        traces_sample_rate=0,
        data_collection={
            "user_info": False,
            "cookies": {"mode": "off"},
            "http_headers": {"request": {"mode": "off"}},
            "http_bodies": [],
            "url_query_params": {"mode": "off"},
            "gen_ai": {"inputs": False, "outputs": False},
            "database_query_data": False,
            "queues": False,
            "stack_frame_variables": False,
        },
        **({"transport": transport} if transport is not None else {}),
    )
    sentry_sdk.set_tag("service", service)
    sentry_sdk.set_tag("commit", version)
    return True


async def api_ready(api_url: str, *, transport: httpx.AsyncBaseTransport | None = None) -> bool:
    """Whether the API's GET /health/ready answers 200. Never raises."""
    url = api_url.rstrip("/") + "/health/ready"
    try:
        # A plain client: the API is on the internal network, which the feed
        # clients (`netguard`) refuse to reach.
        async with httpx.AsyncClient(timeout=READY_TIMEOUT, transport=transport) as client:
            response = await client.get(url)
    except httpx.HTTPError as exc:
        log.warning("API readiness check failed: %r", exc)
        return False
    if response.status_code != 200:
        log.warning("API readiness check answered %d", response.status_code)
        return False
    return True


async def check_in(
    api_url: str | None,
    *,
    transport: httpx.AsyncBaseTransport | None = None,
) -> str | None:
    """Send the cron monitor's check-in; returns its status, or None when none was sent.

    Only when Sentry is on (SENTRY_DSN set). Without `api_url` only the worker is
    covered. Never raises: a failing API call or check-in is logged, not the job's error.
    """
    if not sentry_sdk.get_client().is_active():
        return None
    try:
        ok = await api_ready(api_url, transport=transport) if api_url else True
        status = "ok" if ok else "error"
        capture_checkin(
            monitor_slug=CRON_MONITOR_SLUG,
            status=status,
            monitor_config=MONITOR_CONFIG,  # type: ignore[arg-type]
        )
    except Exception as exc:  # monitoring must never fail the job
        log.warning("Sentry check-in failed: %r", exc)
        return None
    return status
