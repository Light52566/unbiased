"""Error tracking (Sentry) for the worker's HTTP server and its job runner.

Off unless SENTRY_DSN is set. Every event carries the release (APP_VERSION, the image's
git sha) and a `commit` tag, so an error can be traced to the build that threw it. The
FastAPI and arq integrations turn on by themselves: unhandled errors in a request or a job
are reported. No user info, headers, bodies, query strings, local variables or job
arguments are sent, because they can hold article text or a reader's snippet.
"""

import os
from collections.abc import Mapping
from typing import Any

import sentry_sdk

from worker import __version__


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
