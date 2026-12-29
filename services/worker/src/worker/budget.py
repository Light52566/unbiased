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

The admin dashboard can switch LLM scoring off and override the budget at runtime
(`llm_control`). `check` reads that row before every call, so a change applies on the next
call without a restart. Off raises `LLMDisabled` (a `BudgetExhausted`): articles wait,
exactly as when the budget is spent. Each recorded call also adds its tokens to
`llm_usage`, per day and model, and to `llm_purpose_usage`, per day and purpose (pasted
snippets or fetched stories), for the dashboard.

With two LLM families the cap is split by model (#583): a `DailyBudget` with a `model`
stops when that model's own spend (from `llm_usage`) reaches its share, and every budget
also stops when the day's total reaches the whole cap. Measuring the share on the total
instead let Claude spend Gemini's half first, so Gemini never ran.

The score step can release the budget in slots through the day (`BudgetSlots`, #604):
with N local times, an equal part opens at each, so after the k-th slot k/N of the day's
budget may be spent and parts not used carry over. Before the first slot no paid call is
made. Without slots (and always for POST /score) the whole budget is there from the reset.

Spend tiers (#315): the budget is the hard cap for curated feeds. Less essential scoring
pauses earlier, at a share of it measured on the day's total spend: articles of custom
(reader-added, not curated) sources at LLM_CUSTOM_SOURCES_SHARE, then pasted snippets at
LLM_SNIPPETS_SHARE. A paused tier raises `BudgetPaused` (a `BudgetExhausted`, so callers
treat it the same way). Every budget logs one warning a day once the total reaches
LLM_ALERT_SHARE of the day's whole budget.

Cost per custom source (#314): while the score step scores an article of a custom source it
sets `scoring_source` to the source's id, and every call recorded meanwhile is also added to
`custom_source_usage` for that day and source.

Batch API (#888): with custom-source batches on, the score step sets `batch_only` while it
scores an article of a custom source. A batchable scorer (Claude, Gemini) then answers only from
stored batch answers and raises `AwaitingBatch` (a `BudgetExhausted`) instead of calling.
"""

import logging
from collections.abc import Callable
from contextvars import ContextVar
from dataclasses import dataclass, replace
from datetime import UTC, date, datetime, time
from typing import Any, Literal, Protocol
from zoneinfo import ZoneInfo

from psycopg_pool import AsyncConnectionPool

from worker.config import Settings, parse_slot_times

log = logging.getLogger(__name__)

#: What a call scored: text a reader pasted (POST /score) or a fetched article.
Purpose = Literal["snippet", "story"]
#: What a budget pays for, from most to least essential (#315).
Tier = Literal["curated", "custom_sources", "snippets"]
#: The custom source whose article is being scored in this task (#314); None otherwise.
scoring_source: ContextVar[str | None] = ContextVar("scoring_source", default=None)
#: True while the score step scores an article that goes through the Batch API (#888).
batch_only: ContextVar[bool] = ContextVar("batch_only", default=False)


class BudgetExhausted(RuntimeError):
    """The LLM budget for the current UTC day is spent."""

    code = "llm_budget_exhausted"


class BudgetUnavailable(BudgetExhausted):
    """The spend ledger could not be read, so the budget is treated as spent (fail closed)."""


class BudgetPaused(BudgetExhausted):
    """The day's spend reached this tier's share of the budget (custom sources, snippets);
    curated feeds still score up to the whole budget."""


class AwaitingBatch(BudgetExhausted):
    """The answer comes from a Batch API run that has not returned it yet (#888)."""


class LLMDisabled(BudgetExhausted):
    """LLM scoring is switched off on the admin dashboard."""

    code = "llm_disabled"


@dataclass(frozen=True)
class LLMControl:
    """The runtime switches in `llm_control`. The defaults apply when no row exists."""

    enabled: bool = True
    #: Overrides LLM_DAILY_BUDGET_USD when set.
    daily_budget_usd: float | None = None


@dataclass(frozen=True)
class Usage:
    """Billed tokens of one call, added to `llm_usage` and `llm_purpose_usage` with its cost."""

    model: str
    input_tokens: int
    output_tokens: int
    #: Set by `DailyBudget.record` from the budget's own purpose.
    purpose: Purpose = "story"
    #: Set by `DailyBudget.record` from `scoring_source`: the custom source paying for it.
    source_id: str | None = None


class SpendLedger(Protocol):
    async def spent(self, day: date) -> float: ...
    async def spent_by(self, day: date, model: str) -> float: ...
    async def add(self, day: date, usd: float, usage: Usage | None = None) -> None: ...
    async def control(self) -> LLMControl: ...


class MemorySpendLedger:
    """In-process `SpendLedger` (tests)."""

    def __init__(self) -> None:
        self.days: dict[date, float] = {}
        self.usage: dict[tuple[date, str], tuple[int, int, int]] = {}
        self.model_usd: dict[tuple[date, str], float] = {}
        self.purpose_usd: dict[tuple[date, Purpose], float] = {}
        #: (day, custom source id) -> (calls, input tokens, output tokens, usd).
        self.source_usage: dict[tuple[date, str], tuple[int, int, int, float]] = {}
        self.llm_control = LLMControl()

    async def spent(self, day: date) -> float:
        return self.days.get(day, 0.0)

    async def spent_by(self, day: date, model: str) -> float:
        return self.model_usd.get((day, model), 0.0)

    async def add(self, day: date, usd: float, usage: Usage | None = None) -> None:
        self.days[day] = self.days.get(day, 0.0) + usd
        if usage is not None:
            self.model_usd[(day, usage.model)] = self.model_usd.get((day, usage.model), 0.0) + usd
            key = (day, usage.purpose)
            self.purpose_usd[key] = self.purpose_usd.get(key, 0.0) + usd
            if usage.source_id is not None:
                c, i, o, u = self.source_usage.get((day, usage.source_id), (0, 0, 0, 0.0))
                self.source_usage[(day, usage.source_id)] = (
                    c + 1,
                    i + usage.input_tokens,
                    o + usage.output_tokens,
                    u + usd,
                )
            calls, tokens_in, tokens_out = self.usage.get((day, usage.model), (0, 0, 0))
            self.usage[(day, usage.model)] = (
                calls + 1,
                tokens_in + usage.input_tokens,
                tokens_out + usage.output_tokens,
            )

    async def control(self) -> LLMControl:
        return self.llm_control


class PostgresSpendLedger:
    """`SpendLedger` on the `llm_spend` table: one row per UTC day, added to atomically."""

    def __init__(self, pool: AsyncConnectionPool[Any]) -> None:
        self.pool = pool

    async def spent(self, day: date) -> float:
        async with self.pool.connection() as conn:
            cur = await conn.execute("SELECT usd FROM llm_spend WHERE day = %s", (day,))
            row = await cur.fetchone()
        return float(row[0]) if row else 0.0

    async def spent_by(self, day: date, model: str) -> float:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT usd FROM llm_usage WHERE day = %s AND model = %s", (day, model)
            )
            row = await cur.fetchone()
        return float(row[0]) if row else 0.0

    async def add(self, day: date, usd: float, usage: Usage | None = None) -> None:
        async with self.pool.connection() as conn, conn.transaction():
            await add_spend(conn, day, usd, usage)

    async def control(self) -> LLMControl:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT enabled, daily_budget_usd FROM llm_control WHERE id = 1"
            )
            row = await cur.fetchone()
        if row is None:
            return LLMControl()
        return LLMControl(bool(row[0]), None if row[1] is None else float(row[1]))


async def add_spend(conn: Any, day: date, usd: float, usage: Usage | None = None) -> None:
    """Add one call's (or one batch's, #888) cost and tokens to the ledger tables on `conn`,
    inside the caller's transaction."""
    await conn.execute(
        "INSERT INTO llm_spend (day, usd) VALUES (%s, %s) ON CONFLICT (day)"
        " DO UPDATE SET usd = llm_spend.usd + EXCLUDED.usd, updated_at = now()",
        (day, usd),
    )
    if usage is None:
        return
    await conn.execute(
        "INSERT INTO llm_usage (day, model, calls, input_tokens, output_tokens, usd)"
        " VALUES (%s, %s, 1, %s, %s, %s) ON CONFLICT (day, model) DO UPDATE SET"
        " calls = llm_usage.calls + 1,"
        " input_tokens = llm_usage.input_tokens + EXCLUDED.input_tokens,"
        " output_tokens = llm_usage.output_tokens + EXCLUDED.output_tokens,"
        " usd = llm_usage.usd + EXCLUDED.usd, updated_at = now()",
        (day, usage.model, usage.input_tokens, usage.output_tokens, usd),
    )
    await conn.execute(
        "INSERT INTO llm_purpose_usage AS u"
        " (day, purpose, calls, input_tokens, output_tokens, usd)"
        " VALUES (%s, %s, 1, %s, %s, %s) ON CONFLICT (day, purpose) DO UPDATE SET"
        " calls = u.calls + 1,"
        " input_tokens = u.input_tokens + EXCLUDED.input_tokens,"
        " output_tokens = u.output_tokens + EXCLUDED.output_tokens,"
        " usd = u.usd + EXCLUDED.usd, updated_at = now()",
        (day, usage.purpose, usage.input_tokens, usage.output_tokens, usd),
    )
    if usage.source_id is not None:
        await add_source_usage(
            conn, day, usage.source_id, usage.input_tokens, usage.output_tokens, usd
        )


async def add_source_usage(
    conn: Any, day: date, source_id: str, input_tokens: int, output_tokens: int, usd: float
) -> None:
    """Add one call (or batch) to `custom_source_usage` for `source_id` on `day`."""
    await conn.execute(
        "INSERT INTO custom_source_usage AS u"
        " (day, source_id, calls, input_tokens, output_tokens, usd)"
        " VALUES (%s, %s, 1, %s, %s, %s) ON CONFLICT (day, source_id) DO UPDATE"
        " SET calls = u.calls + 1,"
        " input_tokens = u.input_tokens + EXCLUDED.input_tokens,"
        " output_tokens = u.output_tokens + EXCLUDED.output_tokens,"
        " usd = u.usd + EXCLUDED.usd, updated_at = now()",
        (day, source_id, input_tokens, output_tokens, usd),
    )


def utc_now() -> datetime:
    return datetime.now(UTC)


@dataclass(frozen=True)
class BudgetSlots:
    """Local times at which an equal part of the day's budget opens (#604)."""

    times: tuple[time, ...]
    tz: ZoneInfo

    @classmethod
    def parse(cls, spec: str, tz_name: str) -> "BudgetSlots | None":
        """Slots from "07:00,12:00"; None for an empty spec. Raises ValueError."""
        times = parse_slot_times(spec)
        return cls(times, ZoneInfo(tz_name)) if times else None

    def released(self, now: datetime) -> float:
        """Share of the day's budget open at `now`: slots passed today (local) / slots."""
        local = now.astimezone(self.tz).time()
        return sum(t <= local for t in self.times) / len(self.times)

    def next_opening(self, now: datetime) -> time | None:
        """The next slot's local time today, or None after the last one."""
        local = now.astimezone(self.tz).time()
        return next((t for t in self.times if t > local), None)


class DailyBudget:
    """The day's cap: `share` of the budget, which is `llm_control.daily_budget_usd` when set
    and else `limit_usd` (LLM_DAILY_BUDGET_USD; None = no cap).

    Without `model` the share is measured on the day's total spend. With `model` it is
    measured on that model's own spend, and the whole budget still caps the total.

    `purpose` only labels the recorded usage; both purposes draw on the same budget.

    `tier` names what this budget pays for. Below 1, `pause_share` pauses it once the day's
    total reaches that share of the (open part of the) budget, before the hard cap (#315).
    `alert_share` logs one warning a day once the total reaches that share of the day's
    whole budget; None = no alert."""

    def __init__(
        self,
        ledger: SpendLedger,
        limit_usd: float | None,
        *,
        share: float = 1.0,
        model: str | None = None,
        slots: BudgetSlots | None = None,
        purpose: Purpose = "story",
        tier: Tier = "curated",
        pause_share: float = 1.0,
        alert_share: float | None = None,
        now: Callable[[], datetime] = utc_now,
    ) -> None:
        self.ledger = ledger
        self.slots = slots
        self.limit_usd = limit_usd
        self.share = share
        self.model = model
        self.purpose: Purpose = purpose
        self.tier: Tier = tier
        self.pause_share = pause_share
        self.alert_share = alert_share
        self._now = now
        self._capped: tuple[date, float] | None = None
        self._paused: tuple[date, float] | None = None
        self._alerted: date | None = None
        self._disabled_logged = False

    def today(self) -> date:
        return self._now().astimezone(UTC).date()

    async def check(self) -> None:
        """Raise `LLMDisabled` when LLM scoring is switched off and `BudgetExhausted` when
        today's spend has reached the budget."""
        now = self._now()
        day = now.astimezone(UTC).date()
        try:
            control = await self.ledger.control()
        except Exception as e:
            log.warning("LLM control unreadable (%s); treating the budget as spent", e)
            raise BudgetUnavailable(f"LLM control unreadable for {day}") from e
        if not control.enabled:
            if not self._disabled_logged:
                self._disabled_logged = True
                log.warning("LLM scoring is switched off on the admin dashboard")
            raise LLMDisabled("LLM scoring is switched off")
        self._disabled_logged = False
        whole = control.daily_budget_usd if control.daily_budget_usd is not None else self.limit_usd
        if whole is None:
            return
        released = self.slots.released(now) if self.slots else 1.0
        base = whole * released
        limit = base * self.share
        try:
            total = spent = await self.ledger.spent(day)
            if self.model is not None:
                if total >= base:  # the whole cap, shared by every model
                    limit = base
                else:
                    spent = await self.ledger.spent_by(day, self.model)
        except Exception as e:
            log.warning(
                "LLM spend ledger unreachable (%s); treating the budget as spent for %s (UTC)",
                e,
                day,
            )
            raise BudgetUnavailable(f"LLM spend ledger unreachable for {day}") from e
        alert = self.alert_share is not None and total >= whole * self.alert_share
        if alert and self._alerted != day:
            self._alerted = day
            log.warning(
                "LLM spend alert: spent %.6f of the %.2f USD daily budget on %s (UTC),"
                " past the %.0f%% alert threshold",
                total,
                whole,
                day,
                (self.alert_share or 0) * 100,
            )
        if self.pause_share < 1 and total >= base * self.pause_share:
            if self._paused != (day, released):
                self._paused = (day, released)
                # Once the whole (open) budget is spent, curated feeds stop too.
                rest = "; curated feeds go on to the whole budget" if total < base else ""
                log.warning(
                    "LLM scoring of %s paused: spent %.6f of %.2f USD (%.0f%% of the budget)"
                    " on %s (UTC)%s",
                    self.tier.replace("_", " "),
                    total,
                    base,
                    self.pause_share * 100,
                    day,
                    rest,
                )
            raise BudgetPaused(f"LLM scoring of {self.tier} paused for {day}")
        if spent < limit:
            return
        if self._capped != (day, released):
            self._capped = (day, released)
            opening = self.slots.next_opening(now) if self.slots else None
            log.warning(
                "LLM %s reached%s: spent %.6f of %.2f USD on %s (UTC); LLM scoring paused until %s",
                "budget slot" if self.slots else "daily budget",
                f" for {self.model}" if self.model and limit < base else "",
                spent,
                limit,
                day,
                f"the {opening:%H:%M} slot ({self.slots.tz.key})"
                if opening and self.slots
                else "the next UTC day",
            )
        raise BudgetExhausted(f"LLM budget of {limit:.2f} USD spent for {day}")

    async def record(self, usd: float, usage: Usage | None = None) -> None:
        if usd > 0 or usage is not None:
            if usage is not None:
                usage = replace(usage, purpose=self.purpose, source_id=scoring_source.get())
            await self.ledger.add(self.today(), usd, usage)


def score_slots(settings: Settings) -> BudgetSlots | None:
    """The score step's budget slots (LLM_BUDGET_SLOTS), None when unset."""
    return BudgetSlots.parse(settings.llm_budget_slots, settings.llm_budget_timezone)


def daily_budget(
    settings: Settings,
    ledger: SpendLedger,
    slots: BudgetSlots | None = None,
    *,
    purpose: Purpose = "story",
) -> DailyBudget:
    """The budget from LLM_DAILY_BUDGET_USD (None = no cap unless the dashboard sets one).
    Always built, so the dashboard's on/off switch and budget apply. Snippets pause at
    LLM_SNIPPETS_SHARE of it (#315)."""
    snippet = purpose == "snippet"
    return DailyBudget(
        ledger,
        settings.llm_daily_budget_usd,
        slots=slots,
        purpose=purpose,
        tier="snippets" if snippet else "curated",
        pause_share=settings.llm_snippets_share if snippet else 1.0,
        alert_share=settings.llm_alert_share,
    )


def custom_sources_budget(
    settings: Settings, ledger: SpendLedger, slots: BudgetSlots | None = None
) -> DailyBudget:
    """The score step's gate for articles of custom (not curated) sources: paused once the
    day's total reaches LLM_CUSTOM_SOURCES_SHARE of the budget (#315)."""
    return DailyBudget(
        ledger,
        settings.llm_daily_budget_usd,
        slots=slots,
        tier="custom_sources",
        pause_share=settings.llm_custom_sources_share,
    )


def secondary_budget(
    settings: Settings, ledger: SpendLedger, slots: BudgetSlots | None = None
) -> DailyBudget:
    """The Gemini scorer's budget in the score step: the same ledger, capped at
    GEMINI_BUDGET_SHARE of the day's budget, counted on Gemini's own spend."""
    return DailyBudget(
        ledger,
        settings.llm_daily_budget_usd,
        share=settings.gemini_budget_share,
        model=settings.gemini_model,
        slots=slots,
        alert_share=settings.llm_alert_share,
    )


def primary_budget(
    settings: Settings, ledger: SpendLedger, slots: BudgetSlots | None = None
) -> DailyBudget:
    """Claude's budget when Gemini also scores: the rest of the day's budget after
    GEMINI_BUDGET_SHARE, counted on Claude's own spend, so neither family starves the other."""
    return DailyBudget(
        ledger,
        settings.llm_daily_budget_usd,
        share=1.0 - settings.gemini_budget_share,
        model=settings.llm_model,
        slots=slots,
        alert_share=settings.llm_alert_share,
    )
