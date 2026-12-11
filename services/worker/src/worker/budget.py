"""Daily spend cap for LLM calls (LLM_DAILY_BUDGET_USD).

The cost of every LLM call is added to a ledger keyed by UTC day. Before a call the
scorer asks `DailyBudget.check`; once the day's total reaches the budget it raises
`BudgetExhausted`, so articles stay pending until the next UTC day. The Postgres ledger
(`llm_spend`) survives worker restarts and is shared by the cron jobs and POST /score.

Calls already in flight when the budget is reached still complete, so the day's total can
overshoot by at most the cost of the calls running at once.

When the ledger is unreachable the check fails closed: `check` raises `BudgetUnavailable`
(a `BudgetExhausted`), so no paid call is made while the day's spend cannot be read and
articles stay pending, exactly as when the budget is spent. A cap that cannot be verified
is treated as reached: an outage costs scoring time, never money. Recording a call's cost
after the call is best effort: the caller logs a failed `record` and keeps the result,
because the money is already spent (see `LLMRubricScorer`).
"""

import logging
from collections.abc import Callable
from datetime import UTC, date, datetime
from typing import Any, Protocol

from psycopg_pool import AsyncConnectionPool

from worker.config import Settings

log = logging.getLogger(__name__)


class BudgetExhausted(RuntimeError):
    """The LLM budget for the current UTC day is spent."""

    code = "llm_budget_exhausted"


class BudgetUnavailable(BudgetExhausted):
    """The spend ledger could not be read, so the budget is treated as spent (fail closed)."""


class SpendLedger(Protocol):
    async def spent(self, day: date) -> float: ...
    async def add(self, day: date, usd: float) -> None: ...


class MemorySpendLedger:
    """In-process `SpendLedger` (tests)."""

    def __init__(self) -> None:
        self.days: dict[date, float] = {}

    async def spent(self, day: date) -> float:
        return self.days.get(day, 0.0)

    async def add(self, day: date, usd: float) -> None:
        self.days[day] = self.days.get(day, 0.0) + usd


class PostgresSpendLedger:
    """`SpendLedger` on the `llm_spend` table: one row per UTC day, added to atomically."""

    def __init__(self, pool: AsyncConnectionPool[Any]) -> None:
        self.pool = pool

    async def spent(self, day: date) -> float:
        async with self.pool.connection() as conn:
            cur = await conn.execute("SELECT usd FROM llm_spend WHERE day = %s", (day,))
            row = await cur.fetchone()
        return float(row[0]) if row else 0.0

    async def add(self, day: date, usd: float) -> None:
        async with self.pool.connection() as conn:
            await conn.execute(
                "INSERT INTO llm_spend (day, usd) VALUES (%s, %s) ON CONFLICT (day)"
                " DO UPDATE SET usd = llm_spend.usd + EXCLUDED.usd, updated_at = now()",
                (day, usd),
            )


def utc_now() -> datetime:
    return datetime.now(UTC)


class DailyBudget:
    def __init__(
        self, ledger: SpendLedger, limit_usd: float, *, now: Callable[[], datetime] = utc_now
    ) -> None:
        self.ledger = ledger
        self.limit_usd = limit_usd
        self._now = now
        self._capped_day: date | None = None

    def today(self) -> date:
        return self._now().astimezone(UTC).date()

    async def check(self) -> None:
        """Raise `BudgetExhausted` when today's spend has reached the budget."""
        day = self.today()
        try:
            spent = await self.ledger.spent(day)
        except Exception as e:
            log.warning(
                "LLM spend ledger unreachable (%s); treating the budget as spent for %s (UTC)",
                e,
                day,
            )
            raise BudgetUnavailable(f"LLM spend ledger unreachable for {day}") from e
        if spent < self.limit_usd:
            return
        if self._capped_day != day:
            self._capped_day = day
            log.warning(
                "LLM daily budget reached: spent %.6f of %.2f USD on %s (UTC); "
                "LLM scoring paused until the next UTC day",
                spent,
                self.limit_usd,
                day,
            )
        raise BudgetExhausted(f"LLM budget of {self.limit_usd:.2f} USD spent for {day}")

    async def record(self, usd: float) -> None:
        if usd > 0:
            await self.ledger.add(self.today(), usd)


def daily_budget(settings: Settings, ledger: SpendLedger) -> DailyBudget | None:
    """The budget from LLM_DAILY_BUDGET_USD, or None when it is not set (no cap)."""
    if settings.llm_daily_budget_usd is None:
        return None
    return DailyBudget(ledger, settings.llm_daily_budget_usd)


def secondary_budget(settings: Settings, ledger: SpendLedger) -> DailyBudget | None:
    """The Gemini scorer's budget in the score step: the same ledger, capped at
    GEMINI_BUDGET_SHARE of LLM_DAILY_BUDGET_USD, so Claude keeps the rest of the day's
    budget. None when there is no cap."""
    if settings.llm_daily_budget_usd is None:
        return None
    return DailyBudget(ledger, settings.llm_daily_budget_usd * settings.gemini_budget_share)
