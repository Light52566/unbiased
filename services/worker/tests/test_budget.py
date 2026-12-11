"""Daily LLM spend cap (#416), with the mocked LLM and Turkish text."""

import logging
from datetime import UTC, date, datetime, timedelta
from typing import Any

import pytest
from fake_llm import PRICING, FakeClient, fake_scorer, registry_of
from fastapi.testclient import TestClient
from psycopg_pool import AsyncConnectionPool
from test_score_step import MemoryScoreStore, tr_article

from worker.api import app, get_scorers
from worker.budget import (
    BudgetExhausted,
    BudgetUnavailable,
    DailyBudget,
    MemorySpendLedger,
    PostgresSpendLedger,
    daily_budget,
)
from worker.config import Settings
from worker.prior import SourcePriorScorer
from worker.score_step import score_pending
from worker.scoring import AXIS_IDS, ScorerRegistry

NOW = datetime(2026, 12, 9, 21, 0, tzinfo=UTC)
#: What one fake LLM call costs (1,000 input and 200 output tokens).
CALL_USD = PRICING.cost(1000, 200)


class Clock:
    def __init__(self, now: datetime) -> None:
        self.now = now

    def __call__(self) -> datetime:
        return self.now


async def test_scoring_stops_at_the_budget_and_resumes_the_next_utc_day(
    caplog: pytest.LogCaptureFixture,
) -> None:
    clock = Clock(NOW)
    # Room for exactly four calls: one article's three axes and one more axis.
    budget = DailyBudget(MemorySpendLedger(), 3.5 * CALL_USD, now=clock)
    client = FakeClient()
    registry = ScorerRegistry()
    registry.enable(fake_scorer(client, budget=budget))
    store = MemoryScoreStore([tr_article(f"tr-{i}", f"Haber {i}") for i in range(3)])
    prior = SourcePriorScorer()

    with caplog.at_level(logging.WARNING, logger="worker.budget"):
        first = await score_pending(store, prior, registry, now=NOW, limit=10, concurrency=1)
        again = await score_pending(store, prior, registry, now=NOW, limit=10, concurrency=1)
    assert len(client.messages.calls) == 4
    assert first.scored == 4 and first.over_budget == 5 and first.failed == 0
    assert again.scored == 0 and again.over_budget == 5
    assert len([r for r in caplog.records if "budget reached" in r.message]) == 1

    clock.now = NOW + timedelta(hours=3)  # 00:00 UTC on the next day
    resumed = await score_pending(store, prior, registry, now=clock.now, limit=10, concurrency=1)
    assert resumed.scored == 4
    assert len(client.messages.calls) == 8
    # Newest first: the newest article finished on day one, the next newest is done now.
    done = {(a, axis) for a, axis, v in store.rows if v.startswith("blend@")}
    assert {("tr-1", axis) for axis in AXIS_IDS} <= done


async def test_spent_budget_survives_a_restart(pg_pool: AsyncConnectionPool[Any]) -> None:
    async with pg_pool.connection() as conn:
        await conn.execute("TRUNCATE llm_spend")
    clock = Clock(NOW)
    before = DailyBudget(PostgresSpendLedger(pg_pool), 2.5 * CALL_USD, now=clock)
    scorer = fake_scorer(budget=before)
    for axis in AXIS_IDS[:2]:
        await scorer.score("Faiz sabit kaldı.", language="tr", country="TR", axis=axis)
    await before.check()  # 2 of 2.5 calls spent: still open

    # A new process: fresh scorer, budget and ledger objects on the same database.
    after = DailyBudget(PostgresSpendLedger(pg_pool), 2.5 * CALL_USD, now=clock)
    assert await after.ledger.spent(NOW.date()) == pytest.approx(2 * CALL_USD)
    third = fake_scorer(budget=after)
    await third.score("Muhalefet itiraz etti.", language="tr", country="TR", axis=AXIS_IDS[2])
    with pytest.raises(BudgetExhausted):
        await after.check()
    clock.now = NOW + timedelta(days=1)
    await after.check()


class BrokenLedger(MemorySpendLedger):
    """A ledger whose reads and/or writes fail, as when Postgres is unreachable."""

    def __init__(self, *, spent: bool = False, add: bool = False) -> None:
        super().__init__()
        self.fail_spent = spent
        self.fail_add = add

    async def spent(self, day: date) -> float:
        if self.fail_spent:
            raise ConnectionError("ledger down")
        return await super().spent(day)

    async def add(self, day: date, usd: float) -> None:
        if self.fail_add:
            raise ConnectionError("ledger down")
        await super().add(day, usd)


async def test_a_failed_record_keeps_the_score_and_logs(
    caplog: pytest.LogCaptureFixture,
) -> None:
    client = FakeClient()
    scorer = fake_scorer(client, budget=DailyBudget(BrokenLedger(add=True), 1.0))
    with caplog.at_level(logging.ERROR, logger="worker.llm_scorer"):
        result = await scorer.score(
            "Merkez Bankası faizi sabit tuttu.", language="tr", country="TR", axis=AXIS_IDS[0]
        )
    assert len(client.messages.calls) == 1
    assert result.score == pytest.approx(-0.4)
    assert any("could not record LLM spend" in r.message for r in caplog.records)


async def test_an_unreachable_ledger_fails_closed(caplog: pytest.LogCaptureFixture) -> None:
    client = FakeClient()
    registry = ScorerRegistry()
    registry.enable(fake_scorer(client, budget=DailyBudget(BrokenLedger(spent=True), 1.0)))
    store = MemoryScoreStore([tr_article("tr-0", "Haber 0")])

    with caplog.at_level(logging.WARNING, logger="worker.budget"):
        run = await score_pending(store, SourcePriorScorer(), registry, now=NOW, limit=10)
    # No paid call while the spend is unknown; the article stays pending, not failed.
    assert client.messages.calls == []
    assert run.scored == 0 and run.failed == 0 and run.over_budget == len(AXIS_IDS)
    assert any("ledger unreachable" in r.message for r in caplog.records)
    with pytest.raises(BudgetUnavailable):
        await DailyBudget(BrokenLedger(spent=True), 1.0).check()


def test_empty_budget_means_no_cap(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("LLM_DAILY_BUDGET_USD", "")
    assert daily_budget(Settings(), MemorySpendLedger()) is None
    monkeypatch.setenv("LLM_DAILY_BUDGET_USD", "5")
    assert daily_budget(Settings(), MemorySpendLedger()) is not None


def test_score_endpoint_answers_503_when_the_budget_is_spent() -> None:
    ledger = MemorySpendLedger()
    ledger.days[datetime.now(UTC).date()] = 1.0
    client = FakeClient()
    scorer = fake_scorer(client, budget=DailyBudget(ledger, 1.0))
    app.dependency_overrides[get_scorers] = lambda: registry_of(scorer)
    try:
        response = TestClient(app).post("/score", json={"text": "Merkez Bankası faizi tuttu."})
    finally:
        app.dependency_overrides.clear()
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "llm_budget_exhausted"
    assert client.messages.calls == []
