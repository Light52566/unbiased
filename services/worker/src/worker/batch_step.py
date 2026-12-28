"""Batch API for articles of custom (reader-added) sources (#888).

Custom sources are the main variable scoring cost, and the provider's Batch API answers the
same request at a lower price within a day. So every CUSTOM_BATCH_HOURS the batch job sends
the pending (article, axis) pairs of custom sources to the Claude scorer as one batch, and
each run collects the batches that have ended. Curated articles and pasted snippets keep the
real-time path.

A batch and its requests are written to `llm_batches` / `llm_batch_items` before the provider
is called, and the provider's id is stored once it accepted the batch, so a batch survives a
worker restart and is collected by a later run. A live request (not `failed`) is unique per
article, axis and scorer version, so no pair is submitted twice. A batch the provider refused
is deleted at once; one left `submitting` by a worker that stopped mid-submit is deleted after
`STALE_SUBMIT`, which puts its pairs back to pending.

Collecting stores each answer under the scorer's cache key (`state = answered`), marks the
requests without an answer (errored, canceled, expired) `failed`, so they are pending again,
and records the batch's tokens and cost at the batch price (LLM_BATCH_DISCOUNT of the live
price) in the usage tables, all in one transaction: spend is recorded once per batch, even
when two runs collect it. A batch counts as one call. The score step then scores the
answered articles with the stored answers (`budget.batch_only`), never calling in real time.

A batch is only sent while the custom-source budget is open (the pause tiers of #315 and the
daily cap). Its cost is known once it ends, so, like calls in flight, it can overshoot the
cap by at most one batch. Articles take their custom source's daily place (#314) when sent.
"""

import logging
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from typing import Any, Protocol

from worker.budget import BudgetExhausted, DailyBudget, Usage
from worker.llm_scorer import LLMRubricScorer, ResponseCache
from worker.prior import SourcePriorScorer
from worker.score_step import (
    MAX_SCORE_ATTEMPTS,
    SCORE_WINDOW,
    ScoreStore,
    blend_versions,
    score_text,
)
from worker.scoring import AxisId, ScorerRegistry

log = logging.getLogger(__name__)

#: Most articles sent in one batch (each with up to one request per axis).
BATCH_ARTICLES = 500
#: A batch still `submitting` this long after it was written was never accepted.
STALE_SUBMIT = timedelta(hours=1)


@dataclass(frozen=True)
class BatchItem:
    """One request of a batch: an article on one axis."""

    custom_id: str
    article_id: str
    axis: AxisId
    scorer_version: str
    cache_key: str
    source_id: str | None


@dataclass(frozen=True)
class BatchAnswer:
    custom_id: str
    text: str
    input_tokens: int
    output_tokens: int


@dataclass(frozen=True)
class BatchSpend:
    """What a batch cost: its total, and per custom source (input, output tokens, usd)."""

    usd: float
    usage: Usage
    by_source: dict[str, tuple[int, int, float]]


class BatchStore(ScoreStore, Protocol):
    async def last_submitted_at(self) -> datetime | None:
        """When the newest batch was written, None before the first."""
        ...

    async def release_stale(self, *, before: datetime) -> int:
        """Delete batches still `submitting` written before `before`; return how many."""
        ...

    async def open_batches(self) -> list[tuple[str, str]]:
        """(batch id, provider id) of every batch the provider accepted and not yet ended."""
        ...

    async def claim(
        self, model: str, items: Sequence[BatchItem], *, now: datetime
    ) -> tuple[str, list[BatchItem]]:
        """Write a `submitting` batch with the `items` that have no live request yet;
        return its id and those items."""
        ...

    async def submitted(self, batch_id: str, provider_id: str) -> None:
        """The provider accepted the batch under `provider_id`."""
        ...

    async def release(self, batch_id: str) -> None:
        """Delete a batch the provider never accepted, so its pairs are pending again."""
        ...

    async def batch_items(self, batch_id: str) -> list[BatchItem]: ...

    async def finish(
        self, batch_id: str, answers: Sequence[BatchAnswer], spend: BatchSpend, *, day: date
    ) -> bool:
        """In one transaction: end the batch, store `answers`, mark its other requests
        `failed` and add `spend` to the usage tables on `day`. False (and nothing done) when
        the batch was already ended."""
        ...

    async def batch_answer(self, cache_key: str) -> str | None:
        """The stored answer under `cache_key`, None without one."""
        ...


class BatchAnswers:
    """`ResponseCache` that falls back to stored batch answers, so the score step reads them
    even after the Redis cache dropped them. Writes go to `cache` only."""

    def __init__(self, cache: ResponseCache, store: BatchStore) -> None:
        self._cache = cache
        self._store = store

    async def get(self, key: str) -> str | None:
        hit = await self._cache.get(key)
        return hit if hit is not None else await self._store.batch_answer(key)

    async def set(self, key: str, value: str) -> None:
        await self._cache.set(key, value)


@dataclass(frozen=True)
class BatchRunResult:
    #: Batches collected this run, and their requests answered or failed (pending again).
    collected: int = 0
    answered: int = 0
    failed: int = 0
    #: Requests sent in this run's new batch.
    submitted: int = 0
    #: Stale `submitting` batches deleted.
    released: int = 0


async def run_batches(
    store: BatchStore,
    scorer: LLMRubricScorer,
    prior: SourcePriorScorer,
    registry: ScorerRegistry,
    *,
    now: datetime,
    every: timedelta,
    discount: float,
    budget: DailyBudget | None = None,
    custom_cap: int | None = None,
    max_attempts: int = MAX_SCORE_ATTEMPTS,
    limit: int = BATCH_ARTICLES,
) -> BatchRunResult:
    """Collect ended batches, then send a new one if the last was sent `every` ago."""
    client: Any = scorer.client
    released = await store.release_stale(before=now - STALE_SUBMIT)
    if released:
        log.warning("deleted %d batch(es) never accepted by the provider", released)
    collected = answered = failed = 0
    for batch_id, provider_id in await store.open_batches():
        try:
            batch = await client.messages.batches.retrieve(provider_id)
            if batch.processing_status != "ended":
                continue
            items = {i.custom_id: i for i in await store.batch_items(batch_id)}
            answers = []
            async for entry in await client.messages.batches.results(provider_id):
                if entry.custom_id in items and entry.result.type == "succeeded":
                    message = entry.result.message
                    text = "".join(b.text for b in message.content if b.type == "text")
                    usage = message.usage
                    answers.append(BatchAnswer(
                        entry.custom_id, text, usage.input_tokens, usage.output_tokens
                    ))  # fmt: skip
            spend = batch_spend(scorer, items, answers, discount)
            if await store.finish(batch_id, answers, spend, day=now.astimezone(UTC).date()):
                collected += 1
                answered += len(answers)
                failed += len(items) - len(answers)
                log.info(
                    "batch %s: %d answered, %d pending again, cost_usd=%.6f",
                    provider_id,
                    len(answers),
                    len(items) - len(answers),
                    spend.usd,
                )
        except Exception:
            log.exception("collecting batch %s failed; trying again next run", provider_id)
    result = BatchRunResult(collected, answered, failed, released=released)
    last = await store.last_submitted_at()
    if last is not None and now - last < every:
        return result
    sent = await submit_batch(
        store, scorer, prior, registry, now=now, budget=budget, custom_cap=custom_cap,
        max_attempts=max_attempts, limit=limit,
    )  # fmt: skip
    return BatchRunResult(collected, answered, failed, sent, released)


def batch_spend(
    scorer: LLMRubricScorer,
    items: dict[str, BatchItem],
    answers: Sequence[BatchAnswer],
    discount: float,
) -> BatchSpend:
    total_in = total_out = 0
    usd = 0.0
    by_source: dict[str, tuple[int, int, float]] = {}
    for a in answers:
        cost = scorer.pricing.cost(a.input_tokens, a.output_tokens) * discount
        total_in += a.input_tokens
        total_out += a.output_tokens
        usd += cost
        if (source := items[a.custom_id].source_id) is not None:
            i, o, u = by_source.get(source, (0, 0, 0.0))
            by_source[source] = (i + a.input_tokens, o + a.output_tokens, u + cost)
    return BatchSpend(usd, Usage(scorer.model, total_in, total_out), by_source)


async def submit_batch(
    store: BatchStore,
    scorer: LLMRubricScorer,
    prior: SourcePriorScorer,
    registry: ScorerRegistry,
    *,
    now: datetime,
    budget: DailyBudget | None = None,
    custom_cap: int | None = None,
    max_attempts: int = MAX_SCORE_ATTEMPTS,
    limit: int = BATCH_ARTICLES,
) -> int:
    """Send the pending pairs of custom sources as one batch; return how many were sent."""
    if budget is not None:
        try:
            await budget.check()
        except BudgetExhausted as e:
            log.info("no custom-source batch sent: %s", e)
            return 0
    articles = await store.pending_scores(
        blend_versions(prior, registry),
        fetched_after=now - SCORE_WINDOW,
        now=now,
        max_attempts=max_attempts,
        limit=limit,
        custom_cap=custom_cap,
        to_batch=scorer.version,
    )
    wanted, params = [], {}
    for article in articles:
        text = score_text(article)
        for axis in article.axes:
            if axis not in scorer.axes or not text:
                continue
            kw: dict[str, Any] = {"language": article.language, "country": article.country}
            custom_id = f"r{len(wanted)}"
            key = scorer.cache_key(text, axis=axis, **kw)
            wanted.append(BatchItem(
                custom_id, article.id, axis, scorer.version, key, article.source_id
            ))  # fmt: skip
            params[custom_id] = scorer.batch_params(text, axis=axis, **kw)
    if not wanted:
        return 0
    batch_id, items = await store.claim(scorer.model, wanted, now=now)
    if not items:
        await store.release(batch_id)
        return 0
    if custom_cap is not None:
        ids = list(dict.fromkeys(i.article_id for i in items))
        await store.take_score_places(ids, day=now.astimezone(UTC).date())
    requests = [{"custom_id": i.custom_id, "params": params[i.custom_id]} for i in items]
    try:
        batch = await scorer.client.messages.batches.create(requests=requests)
    except Exception:
        await store.release(batch_id)
        log.exception("sending a batch of %d requests failed; they stay pending", len(items))
        return 0
    await store.submitted(batch_id, batch.id)
    log.info("sent batch %s: %d requests for custom sources", batch.id, len(items))
    return len(items)
