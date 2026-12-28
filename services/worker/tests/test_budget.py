"""Daily LLM spend cap (#416), with the mocked LLM and Turkish text."""

import logging
from dataclasses import replace
from datetime import UTC, date, datetime, time, timedelta
from typing import Any

import pytest
from fake_llm import PRICING, FakeClient, fake_scorer, registry_of
from fastapi.testclient import TestClient
from psycopg_pool import AsyncConnectionPool
from pydantic import ValidationError
from test_score_step import MemoryScoreStore, tr_article

from worker import api
from worker.api import app, get_scorers
from worker.budget import (
    BudgetExhausted,
    BudgetPaused,
    BudgetSlots,
    BudgetUnavailable,
    DailyBudget,
    LLMControl,
    LLMDisabled,
    MemorySpendLedger,
    PostgresSpendLedger,
    Usage,
    custom_sources_budget,
    daily_budget,
    primary_budget,
    score_slots,
    secondary_budget,
)
from worker.config import Settings
from worker.prior import SourcePriorScorer
from worker.score_step import PendingArticle, score_pending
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

    def __init__(self, *, spent: bool = False, add: bool = False, control: bool = False) -> None:
        super().__init__()
        self.fail_spent = spent
        self.fail_add = add
        self.fail_control = control

    async def spent(self, day: date) -> float:
        if self.fail_spent:
            raise ConnectionError("ledger down")
        return await super().spent(day)

    async def add(self, day: date, usd: float, usage: Usage | None = None) -> None:
        if self.fail_add:
            raise ConnectionError("ledger down")
        await super().add(day, usd, usage)

    async def control(self) -> LLMControl:
        if self.fail_control:
            raise ConnectionError("ledger down")
        return await super().control()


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
    with pytest.raises(BudgetUnavailable):
        await DailyBudget(BrokenLedger(control=True), None).check()


async def test_empty_budget_means_no_cap(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("LLM_DAILY_BUDGET_USD", "")
    ledger = MemorySpendLedger()
    ledger.days[datetime.now(UTC).date()] = 1000.0
    budget = daily_budget(Settings(), ledger)
    await budget.check()  # no cap
    ledger.llm_control = LLMControl(daily_budget_usd=5.0)
    with pytest.raises(BudgetExhausted):
        await budget.check()


async def test_the_switch_stops_and_resumes_scoring_without_a_restart(
    caplog: pytest.LogCaptureFixture,
) -> None:
    ledger = MemorySpendLedger()
    ledger.llm_control = LLMControl(enabled=False)
    client = FakeClient()
    registry = ScorerRegistry()
    registry.enable(fake_scorer(client, budget=DailyBudget(ledger, None, now=Clock(NOW))))
    store = MemoryScoreStore([tr_article("tr-0", "Haber 0")])
    prior = SourcePriorScorer()

    with caplog.at_level(logging.WARNING, logger="worker.budget"):
        off = await score_pending(store, prior, registry, now=NOW, limit=10, concurrency=1)
    # Off is not a failure: nothing is paid for and the article waits.
    assert client.messages.calls == []
    assert off.scored == 0 and off.failed == 0 and off.over_budget == len(AXIS_IDS)
    assert any("switched off" in r.message for r in caplog.records)

    ledger.llm_control = LLMControl(enabled=True)
    on = await score_pending(store, prior, registry, now=NOW, limit=10, concurrency=1)
    assert on.scored == len(AXIS_IDS)
    assert len(client.messages.calls) == len(AXIS_IDS)


async def test_the_dashboard_budget_overrides_the_env_and_keeps_the_gemini_share() -> None:
    ledger = MemorySpendLedger()
    settings = Settings(llm_daily_budget_usd=1.0, gemini_budget_share=0.5)
    claude = daily_budget(settings, ledger)
    gemini = secondary_budget(settings, ledger)
    clock_day = claude.today()
    await ledger.add(clock_day, 1.5, Usage(settings.gemini_model, 1, 1))
    with pytest.raises(BudgetExhausted):
        await claude.check()
    ledger.llm_control = LLMControl(daily_budget_usd=4.0)
    await claude.check()  # 1.5 of 4
    await gemini.check()  # Gemini's 1.5 of 2
    await ledger.add(clock_day, 1.0, Usage(settings.gemini_model, 1, 1))
    await claude.check()
    with pytest.raises(BudgetExhausted):
        await gemini.check()  # Gemini's 2.5 of 2


async def test_each_family_counts_only_its_own_spend_against_its_share() -> None:
    """#583: Claude spending past Gemini's share must not stop Gemini, and the other way round."""
    ledger = MemorySpendLedger()
    settings = Settings(llm_daily_budget_usd=1.0, gemini_budget_share=0.5)
    claude = primary_budget(settings, ledger)
    gemini = secondary_budget(settings, ledger)
    day = claude.today()
    await ledger.add(day, 0.45, Usage(settings.llm_model, 1, 1))
    await claude.check()
    await gemini.check()
    await ledger.add(day, 0.1, Usage(settings.llm_model, 1, 1))  # Claude 0.55 of its 0.5
    with pytest.raises(BudgetExhausted):
        await claude.check()
    await gemini.check()  # total 0.55, but Gemini has spent nothing
    await ledger.add(day, 0.5, Usage(settings.gemini_model, 1, 1))  # Gemini 0.5 of 0.5
    with pytest.raises(BudgetExhausted):
        await gemini.check()


async def test_the_whole_cap_stops_every_family() -> None:
    ledger = MemorySpendLedger()
    settings = Settings(llm_daily_budget_usd=1.0, gemini_budget_share=0.5)
    gemini = secondary_budget(settings, ledger)
    # Spend without a model (e.g. POST /score before #583) still counts toward the cap.
    await ledger.add(gemini.today(), 1.0)
    with pytest.raises(BudgetExhausted):
        await gemini.check()


#: The beta's slots (#604): 07:00, 12:00, 16:00 and 19:00 in Istanbul (UTC+3).
SLOTS = "07:00,12:00,16:00,19:00"


def istanbul(hour: int, minute: int = 0) -> datetime:
    """10 December 2026 at a local Istanbul time, in UTC."""
    return datetime(2026, 12, 10, hour - 3, minute, tzinfo=UTC)


def test_slots_release_an_equal_part_at_each_local_time() -> None:
    slots = score_slots(Settings(llm_budget_slots=SLOTS))
    assert slots is not None
    assert slots.released(istanbul(3, 30)) == 0  # after the UTC reset, before 07:00
    assert slots.released(istanbul(7)) == 0.25
    assert slots.released(istanbul(11, 59)) == 0.25
    assert slots.released(istanbul(12)) == 0.5
    assert slots.released(istanbul(18)) == 0.75
    assert slots.released(istanbul(23, 59)) == 1
    assert slots.next_opening(istanbul(13)) == time(16)
    assert slots.next_opening(istanbul(20)) is None
    assert score_slots(Settings(llm_budget_slots="")) is None


def test_bad_slots_or_time_zone_are_refused() -> None:
    for bad in ("7 am", "07:00+03:00,12:00", "0700", "07:00:30", "24:00"):
        with pytest.raises(ValidationError):
            Settings(llm_budget_slots=bad)
    with pytest.raises(ValueError):
        BudgetSlots.parse("07:00Z", "Europe/Istanbul")  # callers that skip Settings
    with pytest.raises(ValidationError):
        Settings(llm_budget_timezone="Mars/Olympus")


async def test_slotted_budget_opens_in_parts_and_carries_unused_parts_over(
    caplog: pytest.LogCaptureFixture,
) -> None:
    clock = Clock(istanbul(6))
    ledger = MemorySpendLedger()
    budget = DailyBudget(ledger, 1.0, slots=BudgetSlots.parse(SLOTS, "Europe/Istanbul"), now=clock)
    day = budget.today()
    with caplog.at_level(logging.WARNING, logger="worker.budget"):
        with pytest.raises(BudgetExhausted):
            await budget.check()  # nothing before the first slot
        clock.now = istanbul(7)
        await budget.check()
        await ledger.add(day, 0.25)
        with pytest.raises(BudgetExhausted):
            await budget.check()  # the 07:00 part is spent
        with pytest.raises(BudgetExhausted):
            await budget.check()
        clock.now = istanbul(16, 30)  # 12:00 and 16:00 opened; nothing spent since
        await ledger.add(day, 0.45)
        await budget.check()  # 0.70 of 0.75: the unused 12:00 part carried over
        await ledger.add(day, 0.05)
        with pytest.raises(BudgetExhausted):
            await budget.check()
    paused = [r.message for r in caplog.records if "slot reached" in r.message]
    assert len(paused) == 3  # once per slot, not once per check
    assert "until the 07:00 slot (Europe/Istanbul)" in paused[0]
    assert "until the 12:00 slot" in paused[1]
    assert "until the 19:00 slot" in paused[2]


async def test_family_shares_apply_within_the_open_part() -> None:
    ledger = MemorySpendLedger()
    settings = Settings(llm_daily_budget_usd=1.0, gemini_budget_share=0.5, llm_budget_slots=SLOTS)
    clock = Clock(istanbul(12, 30))  # half the day's budget is open: 0.25 per family
    claude = primary_budget(settings, ledger, score_slots(settings))
    gemini = secondary_budget(settings, ledger, score_slots(settings))
    claude._now = gemini._now = clock
    day = claude.today()
    await ledger.add(day, 0.25, Usage(settings.llm_model, 1, 1))
    with pytest.raises(BudgetExhausted):
        await claude.check()
    await gemini.check()
    clock.now = istanbul(19)
    await claude.check()  # 0.25 of its 0.5


async def test_postgres_splits_usage_between_snippets_and_stories(
    pg_pool: AsyncConnectionPool[Any],
) -> None:
    async with pg_pool.connection() as conn:
        await conn.execute("TRUNCATE llm_spend, llm_usage, llm_purpose_usage, llm_control")
    ledger = PostgresSpendLedger(pg_pool)
    clock = Clock(NOW)
    story = fake_scorer(budget=DailyBudget(ledger, None, now=clock))
    snippet = fake_scorer(budget=DailyBudget(ledger, None, purpose="snippet", now=clock))
    for scorer, axes in ((story, AXIS_IDS[:2]), (snippet, AXIS_IDS[:1])):
        for axis in axes:
            await scorer.score("Faiz sabit kaldı.", language="tr", country="TR", axis=axis)
    async with pg_pool.connection() as conn:
        cur = await conn.execute(
            "SELECT purpose, calls, input_tokens, output_tokens, usd FROM llm_purpose_usage"
            " WHERE day = %s ORDER BY purpose",
            (NOW.date(),),
        )
        rows = [(*r[:4], pytest.approx(float(r[4]))) for r in await cur.fetchall()]
    assert rows == [("snippet", 1, 1000, 200, CALL_USD), ("story", 2, 2000, 400, 2 * CALL_USD)]
    # The split is a view of the same money: the budget still counts all of it.
    assert await ledger.spent(NOW.date()) == pytest.approx(3 * CALL_USD)


def test_only_the_score_endpoint_records_snippets(monkeypatch: pytest.MonkeyPatch) -> None:
    purposes: list[str] = []

    def build(*_: object, budget: DailyBudget, **__: object) -> object:
        purposes.append(budget.purpose)
        return fake_scorer()

    monkeypatch.setattr(api, "_spend_pool", lambda: None)
    monkeypatch.setattr(api, "get_settings", lambda: Settings(anthropic_api_key="test"))
    monkeypatch.setattr(api, "build_llm_scorer", build)
    monkeypatch.setattr(api, "build_llm_flagger", build)
    api._configured_scorers.__wrapped__()
    api._configured_flagger.__wrapped__()
    assert purposes == ["snippet", "snippet"]
    ledger = MemorySpendLedger()
    settings = Settings()
    for budget in (daily_budget, primary_budget, secondary_budget):
        assert budget(settings, ledger).purpose == "story"


async def test_postgres_control_and_token_usage(pg_pool: AsyncConnectionPool[Any]) -> None:
    async with pg_pool.connection() as conn:
        await conn.execute("TRUNCATE llm_spend, llm_usage, llm_control")
    ledger = PostgresSpendLedger(pg_pool)
    assert await ledger.control() == LLMControl()
    budget = DailyBudget(ledger, None, now=Clock(NOW))
    scorer = fake_scorer(budget=budget)
    for axis in AXIS_IDS[:2]:
        await scorer.score("Faiz sabit kaldı.", language="tr", country="TR", axis=axis)
    async with pg_pool.connection() as conn:
        cur = await conn.execute(
            "SELECT day, calls, input_tokens, output_tokens, usd FROM llm_usage"
        )
        rows = await cur.fetchall()
        assert len(rows) == 1
        day, calls, tokens_in, tokens_out, usd = rows[0]
        assert (day, calls, tokens_in, tokens_out) == (NOW.date(), 2, 2000, 400)
        assert float(usd) == pytest.approx(2 * CALL_USD)
        cur = await conn.execute("SELECT model FROM llm_usage")
        (model,) = await cur.fetchone() or ("",)
    assert await ledger.spent_by(NOW.date(), model) == pytest.approx(2 * CALL_USD)
    assert await ledger.spent_by(NOW.date(), "another-model") == 0.0
    async with pg_pool.connection() as conn:
        await conn.execute(
            "INSERT INTO llm_control (id, enabled, daily_budget_usd) VALUES (1, false, 0.25)"
        )
    assert await ledger.control() == LLMControl(enabled=False, daily_budget_usd=0.25)
    with pytest.raises(LLMDisabled):
        await budget.check()


def test_score_endpoint_answers_503_when_llm_scoring_is_off() -> None:
    ledger = MemorySpendLedger()
    ledger.llm_control = LLMControl(enabled=False)
    client = FakeClient()
    scorer = fake_scorer(client, budget=DailyBudget(ledger, None))
    app.dependency_overrides[get_scorers] = lambda: registry_of(scorer)
    try:
        response = TestClient(app).post("/score", json={"text": "Merkez Bankası faizi tuttu."})
    finally:
        app.dependency_overrides.clear()
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "llm_disabled"
    assert client.messages.calls == []


#: Budget 1 USD: alert at 0.5, custom sources pause at 0.6, snippets at 0.8, curated at 1.
TIERED = Settings(
    llm_daily_budget_usd=1.0,
    llm_alert_share=0.5,
    llm_custom_sources_share=0.6,
    llm_snippets_share=0.8,
)


async def test_alert_is_logged_once_a_day_at_the_threshold(
    caplog: pytest.LogCaptureFixture,
) -> None:
    clock = Clock(NOW)
    ledger = MemorySpendLedger()
    budget = DailyBudget(ledger, 1.0, alert_share=TIERED.llm_alert_share, now=clock)
    with caplog.at_level(logging.WARNING, logger="worker.budget"):
        await ledger.add(NOW.date(), 0.49)
        await budget.check()
        assert not [r for r in caplog.records if "spend alert" in r.message]
        await ledger.add(NOW.date(), 0.01)
        await budget.check()  # the alert does not stop scoring
        await ledger.add(NOW.date(), 0.2)
        await budget.check()
        clock.now = NOW + timedelta(days=1)
        await ledger.add(clock.now.date(), 0.5)
        await budget.check()
    alerts = [r.message for r in caplog.records if "spend alert" in r.message]
    assert len(alerts) == 2  # once per UTC day, not once per check
    assert "0.500000 of the 1.00 USD daily budget on 2026-12-09" in alerts[0]
    assert "50% alert threshold" in alerts[0]


async def test_tiers_pause_custom_sources_then_snippets_and_curated_last(
    caplog: pytest.LogCaptureFixture,
) -> None:
    ledger = MemorySpendLedger()
    curated = daily_budget(TIERED, ledger)
    custom = custom_sources_budget(TIERED, ledger)
    snippets = daily_budget(TIERED, ledger, purpose="snippet")
    day = curated.today()
    with caplog.at_level(logging.WARNING, logger="worker.budget"):
        await ledger.add(day, 0.59)
        for budget in (curated, custom, snippets):
            await budget.check()
        await ledger.add(day, 0.01)  # 0.6: custom sources pause
        with pytest.raises(BudgetPaused):
            await custom.check()
        await snippets.check()
        await curated.check()
        await ledger.add(day, 0.2)  # 0.8: snippets pause too
        with pytest.raises(BudgetPaused) as paused:
            await snippets.check()
        await curated.check()
        await ledger.add(day, 0.2)  # 1.0: the hard cap stops curated feeds
        with pytest.raises(BudgetExhausted) as spent:
            await curated.check()
    # A paused snippet answers like a spent budget (POST /score: 503 llm_budget_exhausted).
    assert paused.value.code == "llm_budget_exhausted"
    assert not isinstance(spent.value, BudgetPaused)
    messages = [r.message for r in caplog.records if "paused:" in r.message]
    assert [m.split(" paused")[0] for m in messages] == [
        "LLM scoring of custom sources",
        "LLM scoring of snippets",
    ]
    assert all("curated feeds go on" in m for m in messages)


async def test_pause_log_does_not_promise_curated_feeds_once_the_cap_is_spent(
    caplog: pytest.LogCaptureFixture,
) -> None:
    ledger = MemorySpendLedger()
    custom = custom_sources_budget(TIERED, ledger)
    await ledger.add(custom.today(), 1.0)  # the whole cap: curated feeds stop as well
    with caplog.at_level(logging.WARNING, logger="worker.budget"), pytest.raises(BudgetPaused):
        await custom.check()
    messages = [r.message for r in caplog.records if "paused:" in r.message]
    assert len(messages) == 1
    assert "curated feeds go on" not in messages[0]


async def test_tiers_follow_the_dashboard_budget() -> None:
    ledger = MemorySpendLedger()
    custom = custom_sources_budget(TIERED, ledger)
    await ledger.add(custom.today(), 0.7)
    with pytest.raises(BudgetPaused):
        await custom.check()
    ledger.llm_control = LLMControl(daily_budget_usd=2.0)  # pauses at 1.2 now
    await custom.check()


def custom_article(id_: str, title: str) -> PendingArticle:
    return replace(tr_article(id_, title), curated=False)


async def test_score_step_leaves_custom_sources_out_while_they_are_paused() -> None:
    clock = Clock(NOW)
    ledger = MemorySpendLedger()
    client = FakeClient()
    registry = ScorerRegistry()
    registry.enable(fake_scorer(client, budget=DailyBudget(ledger, 1.0, now=clock)))
    custom = DailyBudget(ledger, 1.0, tier="custom_sources", pause_share=0.6, now=clock)
    # The custom article is the newest, so it would be scored first.
    store = MemoryScoreStore([tr_article("tr-curated", "Haber"), custom_article("tr-own", "Kendi")])
    prior = SourcePriorScorer()

    await ledger.add(NOW.date(), 0.6)
    run = await score_pending(store, prior, registry, now=NOW, limit=1, custom_budget=custom)
    assert run.articles == 1 and run.scored == len(AXIS_IDS)
    scored = {a for a, _, v in store.rows if v.startswith("blend@")}
    assert scored == {"tr-curated"}

    clock.now = NOW + timedelta(hours=3)  # the next UTC day: custom sources score again
    run = await score_pending(store, prior, registry, now=clock.now, limit=10, custom_budget=custom)
    assert run.scored == len(AXIS_IDS)
    assert {a for a, _, v in store.rows if v.startswith("blend@")} == {"tr-curated", "tr-own"}


def test_score_endpoint_answers_503_when_snippets_are_paused() -> None:
    ledger = MemorySpendLedger()
    ledger.days[datetime.now(UTC).date()] = 0.8  # below the 1 USD cap, at the snippet share
    client = FakeClient()
    scorer = fake_scorer(client, budget=daily_budget(TIERED, ledger, purpose="snippet"))
    app.dependency_overrides[get_scorers] = lambda: registry_of(scorer)
    try:
        response = TestClient(app).post("/score", json={"text": "Merkez Bankası faizi tuttu."})
    finally:
        app.dependency_overrides.clear()
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "llm_budget_exhausted"
    assert client.messages.calls == []


def test_tier_shares_must_be_shares() -> None:
    for bad in (0.0, 1.5):
        with pytest.raises(ValidationError):
            Settings(llm_alert_share=bad)
        with pytest.raises(ValidationError):
            Settings(llm_custom_sources_share=bad)
        with pytest.raises(ValidationError):
            Settings(llm_snippets_share=bad)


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
