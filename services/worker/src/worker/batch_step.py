"""Batch API for articles of custom (reader-added) sources (#888).

Custom sources are the main variable scoring cost, and the provider's Batch API answers the
same request at a lower price within a day. So every CUSTOM_BATCH_HOURS the batch job sends
the pending (article, axis) pairs of custom sources to each LLM scorer (Claude, and Gemini
since #911, through `scorer.batches`) as one batch per scorer, and each run collects the
batches that have ended. Each scorer sees only the batches of its own model, so the two
never collect, reconcile or time each other's. Curated articles and pasted snippets keep the
real-time path.

A batch and its requests are written to `llm_batches` / `llm_batch_items` before the provider
is called, and the provider's id is stored once it accepted the batch, so a batch survives a
worker restart and is collected by a later run. A live request (not `failed`) is unique per
article, axis and scorer version, so no pair is submitted twice. A batch the provider refused
(a 4xx answer) is deleted at once, which puts its pairs back to pending.

A batch can also stay `submitting` although the provider accepted it: the worker died, or
saving the provider id failed, right after `create`, or `create` timed out after the provider
took it. Such a batch is reconciled after `STALE_SUBMIT`, never just deleted. Every request's
`custom_id` starts with a random token of its batch, and the provider's batch list (newest
first, back to when the batch was written) is searched for a batch whose results carry that
token. A match is adopted (its provider id saved) and collected as usual. The pairs are
released to pending only when every batch in that window has ended without a match. A running
batch's results cannot be read yet, so while one is in the window the stale batch stays held
(logged) and is checked again next run. The provider ends every batch within a day.

Remaining risk: the search relies on the list being newest first and on the worker's API key
seeing the batch (same workspace). A batch the key cannot see while another batch in the
window keeps running is held; one it cannot see once all have ended would be released and
sent again. Both need the key to change workspace between submit and reconcile.

Collecting stores each answer under the scorer's cache key (`state = answered`), marks the
requests without an answer (errored, canceled, expired) `failed`, so they are pending again,
counts each errored request as a failed attempt of its pair (`article_score_attempts`, as the
real-time path does), so one that always errors (too large, say) is sent at most
`max_attempts` times (#908); expired and canceled requests and refused batches use no
attempt. It also records the batch's tokens and cost at the batch price
(LLM_BATCH_DISCOUNT of the live price) in the usage tables, all in one transaction: spend
(and each attempt) is recorded once per batch, even when two runs collect it. A batch counts
as one call. The score step then scores the answered articles with the stored answers
(`budget.batch_only`), never calling in real time.

A batch is only sent while the custom-source budget is open (the pause tiers of #315 and the
daily cap). Its cost is known once it ends, so, like calls in flight, it can overshoot the
cap by at most one batch. Articles take their custom source's daily place (#314) when sent.
"""

import asyncio
import logging
import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Protocol

from worker.budget import BudgetExhausted, DailyBudget, Usage
from worker.llm_scorer import LLMRubricScorer, ResponseCache
from worker.prior import SourcePriorScorer
from worker.score_step import (
    MAX_SCORE_ATTEMPTS,
    SCORE_RETRY_DELAY,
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
#: How far before a stale batch was written the provider's list is searched (clock skew).
CLOCK_SKEW = timedelta(minutes=10)
#: Tries to save the provider id of an accepted batch before leaving it to reconcile.
SAVE_TRIES = 3
#: Seconds before the n-th retry of saving the provider id is n times this.
SAVE_DELAY = 1.0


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
    """Batches of every provider; the methods taking `model` see only that model's (#911)."""

    async def last_submitted_at(self, model: str) -> datetime | None:
        """When the newest batch of `model` was written, None before the first."""
        ...

    async def stale_batches(self, model: str, *, before: datetime) -> list[tuple[str, datetime]]:
        """(batch id, written at) of `model`'s batches still `submitting` written before
        `before`."""
        ...

    async def open_batches(self, model: str) -> list[tuple[str, str]]:
        """(batch id, provider id) of `model`'s batches the provider accepted and not yet
        ended."""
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
        """Delete a batch still `submitting`, so its pairs are pending again."""
        ...

    async def batch_items(self, batch_id: str) -> list[BatchItem]: ...

    async def finish(
        self,
        batch_id: str,
        answers: Sequence[BatchAnswer],
        spend: BatchSpend,
        errored: Sequence[tuple[str, AxisId, str]] = (),
        *,
        now: datetime,
        delay: timedelta,
    ) -> bool:
        """In one transaction: end the batch, store `answers`, mark its other requests
        `failed`, count one failed attempt per `errored` (article id, axis, blend version)
        as `record_score_failures` does, and add `spend` to the usage tables on the UTC day
        of `now`. False (and nothing done) when the batch was already ended."""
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
    #: Stale `submitting` batches deleted (the provider has none of them).
    released: int = 0
    #: Stale `submitting` batches found at the provider and adopted.
    adopted: int = 0
    #: Stale `submitting` batches not matched yet: their pairs stay held.
    held: int = 0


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
    batches: Any = scorer.batches
    model = scorer.model
    stale = {"released": 0, "adopted": 0, "held": 0}
    for batch_id, written_at in await store.stale_batches(model, before=now - STALE_SUBMIT):
        try:
            stale[await reconcile(store, batches, batch_id, written_at)] += 1
        except Exception:
            stale["held"] += 1
            log.exception("checking stale batch %s failed; its requests stay held", batch_id)
    collected = answered = failed = 0
    versions = blend_versions(prior, registry)
    for batch_id, provider_id in await store.open_batches(model):
        try:
            batch = await batches.retrieve(provider_id)
            if batch.processing_status != "ended":
                continue
            items = {i.custom_id: i for i in await store.batch_items(batch_id)}
            answers = []
            errored: list[tuple[str, AxisId, str]] = []
            async for entry in await batches.results(provider_id):
                if entry.custom_id in items and entry.result.type == "errored":
                    item = items[entry.custom_id]
                    errored.append((item.article_id, item.axis, versions[item.axis]))
                elif entry.custom_id in items and entry.result.type == "succeeded":
                    message = entry.result.message
                    text = "".join(b.text for b in message.content if b.type == "text")
                    usage = message.usage
                    answers.append(BatchAnswer(
                        entry.custom_id, text, usage.input_tokens, usage.output_tokens
                    ))  # fmt: skip
            spend = batch_spend(scorer, items, answers, discount)
            if await store.finish(
                batch_id, answers, spend, errored, now=now, delay=SCORE_RETRY_DELAY
            ):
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
                if cleanup := getattr(batches, "cleanup", None):
                    await cleanup(provider_id)  # Gemini: delete the uploaded requests (#941)
        except Exception:
            log.exception("collecting batch %s failed; trying again next run", provider_id)
    result = BatchRunResult(collected, answered, failed, **stale)
    last = await store.last_submitted_at(model)
    if last is not None and now - last < every:
        return result
    sent = await submit_batch(
        store, scorer, prior, registry, now=now, budget=budget, custom_cap=custom_cap,
        max_attempts=max_attempts, limit=limit,
    )  # fmt: skip
    return BatchRunResult(collected, answered, failed, sent, **stale)


async def reconcile(store: BatchStore, batches: Any, batch_id: str, written_at: datetime) -> str:
    """Match a stale `submitting` batch against the provider's batch list by the token in
    its custom ids. Return "adopted", "released" (the provider has no such batch) or "held"
    (a batch that may be it is still running)."""
    ours = {i.custom_id for i in await store.batch_items(batch_id)}
    running = []
    async for batch in batches.list(limit=100):
        if batch.created_at < written_at - CLOCK_SKEW:
            break  # newest first: the rest were created before ours was written
        if batch.processing_status != "ended":
            running.append(batch.id)
            continue
        async for entry in await batches.results(batch.id):
            if entry.custom_id in ours:
                await store.submitted(batch_id, batch.id)
                log.warning("stale batch %s found at the provider as %s", batch_id, batch.id)
                return "adopted"
            break  # one entry is enough: all custom ids of a batch share its token
    if running:
        log.warning(
            "stale batch %s may be one of the running batches %s; its requests stay held",
            batch_id,
            ", ".join(running),
        )
        return "held"
    await store.release(batch_id)
    log.warning("deleted stale batch %s: the provider never accepted it", batch_id)
    return "released"


def refused(error: Exception) -> bool:
    """True when the provider surely did not take the batch (a 4xx answer, from the
    Anthropic SDK or, for Gemini, httpx)."""
    status = getattr(error, "status_code", None)
    if status is None:
        status = getattr(getattr(error, "response", None), "status_code", None)
    return isinstance(status, int) and 400 <= status < 500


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
    token = uuid.uuid4().hex
    wanted: list[BatchItem] = []
    params: dict[str, dict[str, Any]] = {}
    for article in articles:
        text = score_text(article)
        for axis in article.axes:
            if axis not in scorer.axes or not text:
                continue
            kw: dict[str, Any] = {"language": article.language, "country": article.country}
            custom_id = f"{token}_{len(wanted)}"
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
        batch = await scorer.batches.create(requests=requests)
    except Exception as e:
        if refused(e):
            await store.release(batch_id)
            log.exception("a batch of %d requests was refused; they stay pending", len(items))
        else:
            log.exception(
                "sending batch %s failed and the provider may have it; checked after %s",
                batch_id,
                STALE_SUBMIT,
            )
        return 0
    for attempt in range(1, SAVE_TRIES + 1):
        try:
            await store.submitted(batch_id, batch.id)
            break
        except Exception:
            if attempt == SAVE_TRIES:
                log.exception(
                    "saving provider id %s of batch %s failed; it is matched after %s",
                    batch.id,
                    batch_id,
                    STALE_SUBMIT,
                )
                return len(items)
            await asyncio.sleep(SAVE_DELAY * attempt)
    log.info("sent batch %s: %d requests for custom sources", batch.id, len(items))
    return len(items)
