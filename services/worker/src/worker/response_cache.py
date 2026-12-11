"""LLM response cache on Redis, so answers already paid for survive a worker restart (#524).

Keys are the scorers' own cache keys (`<scorer_version>:<input hash>`) under a prefix, kept
for `RESPONSE_CACHE_TTL`. Redis being down or failing never fails a score: a failed read is
a miss (the API is called) and a failed write is logged and skipped.
"""

import logging
from datetime import timedelta
from typing import Protocol

log = logging.getLogger(__name__)

#: How long an answer stays cached; long enough to cover a few days of deploys and retries.
RESPONSE_CACHE_TTL = timedelta(days=3)
KEY_PREFIX = "llm-response:"


class RedisLike(Protocol):
    """The part of `redis.asyncio.Redis` (and arq's `ArqRedis`) this cache uses."""

    async def get(self, name: str) -> bytes | str | None: ...
    async def set(self, name: str, value: str, *, ex: timedelta) -> object: ...


class RedisCache:
    """`ResponseCache` on Redis with a TTL; Redis errors fall back to calling the API."""

    def __init__(self, redis: RedisLike, *, ttl: timedelta = RESPONSE_CACHE_TTL) -> None:
        self._redis = redis
        self._ttl = ttl

    async def get(self, key: str) -> str | None:
        try:
            value = await self._redis.get(KEY_PREFIX + key)
        except Exception as exc:
            log.warning("LLM response cache read failed, calling the API: %r", exc)
            return None
        if isinstance(value, bytes):
            return value.decode()
        return value

    async def set(self, key: str, value: str) -> None:
        try:
            await self._redis.set(KEY_PREFIX + key, value, ex=self._ttl)
        except Exception as exc:
            log.warning("LLM response cache write failed; the answer is not cached: %r", exc)
