"""Redis-backed LLM response cache (#524) against a fake Redis; no server needed."""

import logging
from datetime import timedelta

import pytest
from fake_llm import FakeClient, fake_scorer
from redis.exceptions import ConnectionError as RedisConnectionError

from worker.config import Settings
from worker.jobs import build_scorers
from worker.response_cache import KEY_PREFIX, RESPONSE_CACHE_TTL, RedisCache

TEXT = "Hükümet asgari ücrete yüzde 30 zam yaptı. Muhalefet artışı yetersiz buldu."


class FakeRedis:
    """Stores bytes like a real client without `decode_responses`; `down` makes it fail."""

    def __init__(self) -> None:
        self.data: dict[str, bytes] = {}
        self.ttls: dict[str, timedelta] = {}
        self.down = False

    async def get(self, name: str) -> bytes | None:
        if self.down:
            raise RedisConnectionError("Connection refused")
        return self.data.get(name)

    async def set(self, name: str, value: str, *, ex: timedelta) -> bool:
        if self.down:
            raise RedisConnectionError("Connection refused")
        self.data[name] = value.encode()
        self.ttls[name] = ex
        return True


async def test_after_a_restart_a_cached_answer_makes_no_api_call() -> None:
    redis = FakeRedis()
    first_client = FakeClient()
    before = await fake_scorer(first_client, cache=RedisCache(redis)).score(
        TEXT, language="tr", country="TR", axis="economic"
    )
    assert len(first_client.messages.calls) == 1
    (key,) = redis.data
    assert key.startswith(KEY_PREFIX + before.scorer_version + ":")
    assert redis.ttls[key] == RESPONSE_CACHE_TTL

    # A new process: new scorer, new client, same Redis.
    client = FakeClient()
    after = await fake_scorer(client, cache=RedisCache(redis)).score(
        TEXT, language="tr", country="TR", axis="economic"
    )
    assert client.messages.calls == []
    assert after == before


async def test_redis_down_falls_back_to_the_api(caplog: pytest.LogCaptureFixture) -> None:
    redis = FakeRedis()
    redis.down = True
    client = FakeClient()
    scorer = fake_scorer(client, cache=RedisCache(redis))
    with caplog.at_level(logging.WARNING, logger="worker.response_cache"):
        result = await scorer.score(TEXT, language="tr", country="TR", axis="social")
    assert result.scorer_version == scorer.version
    assert len(client.messages.calls) == 1
    assert redis.data == {}
    messages = [r.getMessage() for r in caplog.records]
    assert any("cache read failed" in m for m in messages)
    assert any("cache write failed" in m for m in messages)

    # Redis back up: the next answer is cached again.
    redis.down = False
    await scorer.score(TEXT, language="tr", country="TR", axis="social")
    assert len(client.messages.calls) == 2 and len(redis.data) == 1


async def test_outage_warnings_are_rate_limited_with_a_suppressed_count(
    caplog: pytest.LogCaptureFixture,
) -> None:
    now = [1000.0]
    redis = FakeRedis()
    redis.down = True
    client = FakeClient()
    cache = RedisCache(redis, warning_interval=timedelta(seconds=60), clock=lambda: now[0])
    scorer = fake_scorer(client, cache=cache)

    def warnings(kind: str) -> list[str]:
        return [r.getMessage() for r in caplog.records if f"cache {kind} failed" in r.getMessage()]

    with caplog.at_level(logging.WARNING, logger="worker.response_cache"):
        # Five scores inside one interval: one read and one write warning, never a failure.
        for _ in range(5):
            result = await scorer.score(TEXT, language="tr", country="TR", axis="economic")
            assert result.scorer_version == scorer.version
            now[0] += 10
        assert len(client.messages.calls) == 5
        assert len(warnings("read")) == 1 and len(warnings("write")) == 1
        assert "suppressed" not in warnings("read")[0]

        # Past the interval: one more of each, reporting the four suppressed in between.
        now[0] += 20
        await scorer.score(TEXT, language="tr", country="TR", axis="economic")
        assert len(warnings("read")) == 2 and len(warnings("write")) == 2
        assert "(4 similar warnings suppressed)" in warnings("read")[1]
        assert "(4 similar warnings suppressed)" in warnings("write")[1]


async def test_round_trips_bytes_and_str_values_with_the_given_ttl() -> None:
    class DecodingRedis(FakeRedis):
        """A client created with `decode_responses=True` returns str."""

        async def get(self, name: str) -> str | None:  # type: ignore[override]
            value = self.data.get(name)
            return None if value is None else value.decode()

    for redis in (FakeRedis(), DecodingRedis()):
        cache = RedisCache(redis, ttl=timedelta(hours=1))
        await cache.set("k", '{"a": "ğ"}')
        assert await cache.get("k") == '{"a": "ğ"}'
        assert redis.ttls[KEY_PREFIX + "k"] == timedelta(hours=1)
        assert await cache.get("missing") is None


def test_build_scorers_shares_one_redis_cache_between_families() -> None:
    redis = FakeRedis()
    settings = Settings(anthropic_api_key="sk-test", gemini_api_key="g-test")
    claude, gemini = build_scorers(settings, redis=redis).enabled("economic")
    cache = claude._cache  # type: ignore[attr-defined]
    assert isinstance(cache, RedisCache)
    assert gemini._cache is cache  # type: ignore[attr-defined]
