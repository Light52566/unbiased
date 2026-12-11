"""LLM response cache on Redis, so answers already paid for survive a worker restart (#524).

Keys are the scorers' own cache keys (`<scorer_version>:<input hash>`) under a prefix, kept
for `RESPONSE_CACHE_TTL`. Redis being down or failing never fails a score: a failed read is
a miss (the API is called) and a failed write is logged and skipped.

During an outage every score would fail a read and a write, so failure warnings are rate
limited (#530): at most one read and one write warning per `WARNING_INTERVAL`, each
reporting how many were suppressed since the last one.
"""

import logging
import time
from collections.abc import Callable
from datetime import timedelta
from typing import Protocol

log = logging.getLogger(__name__)

#: How long an answer stays cached; long enough to cover a few days of deploys and retries.
RESPONSE_CACHE_TTL = timedelta(days=3)
KEY_PREFIX = "llm-response:"
#: Minimum time between two warnings of the same kind (read or write) while Redis fails.
WARNING_INTERVAL = timedelta(seconds=60)


class _RateLimitedWarning:
    """Logs a warning at most once per interval and counts the ones it suppressed."""

    def __init__(self, message: str, interval: timedelta, clock: Callable[[], float]) -> None:
        self._message = message
        self._interval = interval.total_seconds()
        self._clock = clock
        self._last: float | None = None
        self._suppressed = 0

    def __call__(self, exc: BaseException) -> None:
        now = self._clock()
        if self._last is not None and now - self._last < self._interval:
            self._suppressed += 1
            return
        suffix = f" ({self._suppressed} similar warnings suppressed)" if self._suppressed else ""
        log.warning("%s: %r%s", self._message, exc, suffix)
        self._last = now
        self._suppressed = 0


class RedisLike(Protocol):
    """The part of `redis.asyncio.Redis` (and arq's `ArqRedis`) this cache uses."""

    async def get(self, name: str) -> bytes | str | None: ...
    async def set(self, name: str, value: str, *, ex: timedelta) -> object: ...


class RedisCache:
    """`ResponseCache` on Redis with a TTL; Redis errors fall back to calling the API."""

    def __init__(
        self,
        redis: RedisLike,
        *,
        ttl: timedelta = RESPONSE_CACHE_TTL,
        warning_interval: timedelta = WARNING_INTERVAL,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._redis = redis
        self._ttl = ttl
        self._warn_read = _RateLimitedWarning(
            "LLM response cache read failed, calling the API", warning_interval, clock
        )
        self._warn_write = _RateLimitedWarning(
            "LLM response cache write failed; the answer is not cached", warning_interval, clock
        )

    async def get(self, key: str) -> str | None:
        try:
            value = await self._redis.get(KEY_PREFIX + key)
        except Exception as exc:
            self._warn_read(exc)
            return None
        if isinstance(value, bytes):
            return value.decode()
        return value

    async def set(self, key: str, value: str) -> None:
        try:
            await self._redis.set(KEY_PREFIX + key, value, ex=self._ttl)
        except Exception as exc:
            self._warn_write(exc)
