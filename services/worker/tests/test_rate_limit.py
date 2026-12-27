"""Claude rate limits (#867): stories wait without losing attempts, with Turkish text."""

from datetime import timedelta
from types import SimpleNamespace
from typing import Any

import httpx2
import pytest
from anthropic import RateLimitError
from fake_llm import FakeClient, fake_scorer, registry_of
from fastapi.testclient import TestClient
from test_score_step import NOW, MemoryScoreStore, tr_article

from worker.api import app, get_flagger, get_scorers
from worker.flags import DummyFlagger, LLMFlagger
from worker.llm_scorer import Pricing
from worker.prior import SourcePriorScorer
from worker.rate_limit import (
    DEFAULT_PAUSE_SECONDS,
    RateGate,
    RateLimited,
    estimate_tokens,
    retry_after_seconds,
)
from worker.score_step import ScoreRunResult, score_pending
from worker.scoring import AXIS_IDS, ScorerRegistry


def rate_limit_error(headers: dict[str, str] | None = None) -> RateLimitError:
    request = httpx2.Request("POST", "https://api.anthropic.com/v1/messages")
    response = httpx2.Response(429, headers=headers, request=request)
    return RateLimitError("429 rate limit", response=response, body=None)


class LimitedClient(FakeClient):
    """Answers 429 while `limited`, else like `FakeClient`."""

    def __init__(self, headers: dict[str, str] | None = None) -> None:
        super().__init__()
        self.limited = True
        self.tries = 0
        answer = self.messages.create

        async def create(**request: Any) -> SimpleNamespace:
            self.tries += 1
            if self.limited:
                raise rate_limit_error(headers)
            return await answer(**request)

        self.messages.create = create  # type: ignore[method-assign]


class Clock:
    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now


async def run(store: MemoryScoreStore, registry: ScorerRegistry, **kwargs: Any) -> ScoreRunResult:
    kwargs.setdefault("now", NOW)
    return await score_pending(
        store, SourcePriorScorer(), registry, limit=10, concurrency=1, **kwargs
    )


async def test_rate_limited_story_keeps_its_attempts_and_is_scored_later() -> None:
    client = LimitedClient()
    registry = registry_of(fake_scorer(client))
    store = MemoryScoreStore([tr_article()])
    # More limited runs than SCORE_MAX_ATTEMPTS allows failures.
    for i in range(6):
        result = await run(store, registry, now=NOW + i * timedelta(minutes=5))
        assert (result.scored, result.failed, result.over_budget) == (0, 0, 0)
        assert result.rate_limited == len(AXIS_IDS)
    assert store.attempts == {}

    client.limited = False
    result = await run(store, registry, now=NOW + timedelta(minutes=30))
    assert (result.scored, result.rate_limited) == (len(AXIS_IDS), 0)


async def test_a_429_pauses_the_calls_after_it_until_retry_after() -> None:
    clock, client = Clock(), LimitedClient({"retry-after": "20"})
    registry = registry_of(fake_scorer(client, gate=RateGate(0, clock=clock)))
    store = MemoryScoreStore([tr_article("a"), tr_article("b", "Asgari ücret")])
    await run(store, registry)
    assert client.tries == 1  # of 6 (article, axis) pairs

    client.limited = False
    clock.now = 19.0
    assert (await run(store, registry)).scored == 0
    clock.now = 20.0
    assert (await run(store, registry)).scored == 2 * len(AXIS_IDS)


async def test_calls_over_the_token_rate_wait_for_a_later_run() -> None:
    clock, client = Clock(), FakeClient()
    # The fake bills 1,000 input tokens a call: room for two, then a refill a minute later.
    registry = registry_of(fake_scorer(client, gate=RateGate(2_500, clock=clock)))
    store = MemoryScoreStore([tr_article()])
    first = await run(store, registry)
    assert (first.scored, first.rate_limited, first.failed) == (2, 1, 0)
    assert len(client.messages.calls) == 2
    clock.now = 60.0
    assert (await run(store, registry)).scored == 1


def test_gate_refills_settles_and_lets_a_huge_prompt_through_when_full() -> None:
    clock = Clock()
    gate = RateGate(600, clock=clock)
    gate.acquire(400)
    gate.settle(400, 600)  # it really used the whole bucket
    clock.now = 10.0  # 100 tokens back
    with pytest.raises(RateLimited):
        gate.acquire(101)
    gate.acquire(100)
    with pytest.raises(RateLimited):
        gate.acquire(5_000)
    clock.now = 70.0
    gate.acquire(5_000)
    with pytest.raises(RateLimited):
        gate.acquire(1)


@pytest.mark.parametrize(
    ("headers", "seconds"),
    [
        ({"retry-after": "7"}, 7.0),
        ({}, DEFAULT_PAUSE_SECONDS),
        ({"retry-after": "Sun, 27 Dec 2026 00:00:00 GMT"}, DEFAULT_PAUSE_SECONDS),
        ({"retry-after": "nan"}, DEFAULT_PAUSE_SECONDS),
    ],
)
def test_retry_after(headers: dict[str, str], seconds: float) -> None:
    assert retry_after_seconds(rate_limit_error(headers)) == seconds


def test_estimate_rounds_up() -> None:
    assert estimate_tokens("dört", "ü") == 2


@pytest.mark.parametrize("limited", ["scorer", "flagger"])
def test_snippet_gets_503_with_a_rate_limit_code(limited: str) -> None:
    scorer = fake_scorer(LimitedClient() if limited == "scorer" else FakeClient())
    flagger: Any = DummyFlagger()
    if limited == "flagger":
        client: Any = LimitedClient()
        flagger = LLMFlagger(client, model="claude-test", pricing=Pricing(3.0, 15.0))
    app.dependency_overrides[get_scorers] = lambda: registry_of(scorer)
    app.dependency_overrides[get_flagger] = lambda: flagger
    try:
        response = TestClient(app).post("/score", json={"text": "Vergiler düşecek."})
    finally:
        app.dependency_overrides.clear()
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "llm_rate_limited"
