"""Score step: score new articles on every axis and blend the signals (#32).

For each pending article and axis it runs the source prior and every text scorer enabled
on that axis, then blends them by inverse variance (`worker.blend`). It stores one row per
component `scorer_version` plus one blended row whose version names the component set.
Rows are only ever inserted, never updated, so re-running or changing a scorer adds new
versions next to the old ones.

An axis whose text scorer fails is retried on a later run, after a delay that doubles per
failure (`SCORE_RETRY_DELAY`). Until then, if another text scorer did answer, the answering
components are blended under the blend version of that smaller set (#500), so one failing
provider does not leave articles unscored; a later full blend is newer and replaces it in
the API. With no text scorer answering, the axis stays unblended. After `max_attempts` failures with
the same blend version the axis is no longer retried (#374). A scorer over its
budget (`worker.budget`) is not a failure: the axis is tried again later, and until then
the scorers that did answer are blended as above. With the whole budget spent nothing
answers and the axis waits for the next UTC day. A rate limit (`worker.rate_limit`) is not a
failure either: the axis is tried again by the next run (#867).

The LLM answers also name the article's categories (#855); those that more than half of this
run's LLM answers agree on are stored as `topic-llm` rows, unless the outlet's section already
gave the article a category.
"""

import asyncio
import logging
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import UTC, date, datetime, timedelta
from typing import Protocol

from worker.blend import blend, blend_version, disagreement, widen
from worker.budget import BudgetExhausted, DailyBudget, batch_only, scoring_source
from worker.categorise import majority
from worker.prior import SourceContext, SourcePriorScorer
from worker.rate_limit import RateLimited
from worker.scoring import (
    AXIS_IDS,
    AxisId,
    Basis,
    ScoreResult,
    ScorerRegistry,
    check_score,
    is_classifier,
    is_llm,
)

log = logging.getLogger(__name__)

#: (country, language) pairs with a labelled evaluation set. Only scores for these are
#: marked calibrated; there are none yet, so every score is uncalibrated.
LABELLED_SETS: frozenset[tuple[str, str]] = frozenset()
#: Only articles fetched this recently are scored, so a new scorer version rescores new
#: coverage rather than the whole archive. Feed items published longer ago than this
#: are not extracted at all (`jobs.extract_pending`).
SCORE_WINDOW = timedelta(days=2)
#: A failed (article, axis) is retried after 10, 20, 40, ... minutes.
SCORE_RETRY_DELAY = timedelta(minutes=10)
#: Default for `Settings.score_max_attempts` (SCORE_MAX_ATTEMPTS).
MAX_SCORE_ATTEMPTS = 4


def is_calibrated(country: str, language: str) -> bool:
    return (country.upper(), language.lower()) in LABELLED_SETS


@dataclass(frozen=True)
class PendingArticle:
    id: str
    title: str
    summary: str | None
    text: str | None
    language: str
    country: str
    source: SourceContext
    #: Axes still missing their blended row.
    axes: tuple[AxisId, ...]
    #: False for an article of a custom (reader-added) source.
    curated: bool = True
    #: The source's id; custom sources are charged their LLM cost per day (#314).
    source_id: str | None = None


def score_text(article: PendingArticle) -> str:
    """What the text scorers read: the title, then the body (or the summary without one)."""
    body = article.text or article.summary or ""
    return f"{article.title.strip()}\n\n{body.strip()}".strip()


class ScoreStore(Protocol):
    async def pending_scores(
        self,
        blend_versions: Mapping[AxisId, str],
        *,
        fetched_after: datetime,
        now: datetime,
        max_attempts: int,
        limit: int,
        curated_only: bool = False,
        custom_cap: int | None = None,
        batched: Sequence[str] | None = None,
        to_batch: str | None = None,
    ) -> list[PendingArticle]:
        """Articles fetched after `fetched_after` missing the blended row of
        `blend_versions[axis]` on some axis, with those axes. Newest first by
        `published_at`, then fetch time (#606), so the LLM budget goes to the latest
        stories and articles that keep failing cannot fill every batch.
        An axis is left out while its next attempt is after `now`, and for good once it
        has failed `max_attempts` times with that blend version. Articles with an
        `unscored_topic` (e.g. sports, #846) are never pending. With `curated_only`,
        articles of custom sources are left out (#315).
        With `custom_cap`, an article of a custom source that has no scoring place yet is
        offered only while its source has taken fewer than `custom_cap` places on the UTC
        day of `now`, counting the newer articles offered with it (#314).
        With `batched` (scorer versions), an article of a custom source is offered only once
        a batch answered it for one of those versions (#888, #911). With `to_batch`, only
        articles of custom sources are offered, each with the axes no live batch request of
        that version covers."""
        ...

    async def take_score_places(self, article_ids: Sequence[str], *, day: date) -> None:
        """Give each article (of a custom source) without a scoring place one on `day`."""
        ...

    async def record_score_failures(
        self, failures: Sequence[tuple[str, AxisId, str]], *, now: datetime, delay: timedelta
    ) -> None:
        """Count one failed attempt per (article id, axis, blend version) and hold the
        pair back until `now + delay * 2**(earlier failed attempts)`."""
        ...

    async def save_scores(self, article_id: str, results: Sequence[ScoreResult]) -> int:
        """Insert rows that are not stored yet; return how many were new. Never updates."""
        ...

    async def save_categories(self, article_id: str, topic_ids: Sequence[str]) -> None:
        """Make `topic_ids` the article's categories, replacing those of its event or the
        classifier. Does nothing if its section or a person gave it any."""
        ...


@dataclass(frozen=True)
class ScoreRunResult:
    articles: int = 0
    #: Blended (article, axis) rows stored.
    scored: int = 0
    #: (article, axis) pairs left for a later run because a scorer failed.
    failed: int = 0
    #: Pairs that got a blend of the scorers that did answer, because another failed or
    #: was over its budget; they are tried again for the full blend.
    partial: int = 0
    #: (article, axis) pairs left for the next UTC day because the LLM budget is spent.
    over_budget: int = 0
    #: Pairs left for the next run because the provider's rate limit was reached.
    rate_limited: int = 0


def blend_axis(
    axis: AxisId,
    results: Sequence[ScoreResult],
    version: str,
    *,
    judges: Sequence[ScoreResult] | None = None,
) -> ScoreResult:
    """The blended row of `results` (one axis): inverse-variance score and confidence,
    the union of their evidence in text order, calibrated only if every component is.
    `judges` are the LLM components among `results` (all of them by default); their
    disagreement is stored on the row and, above the threshold, lowers its confidence (#30).
    Shared with snippet scoring (`worker.api`) so both blend the same way (#493)."""
    b = blend([(r.score, r.confidence) for r in results])
    spread = disagreement([r.score for r in (results if judges is None else judges)])
    spans = {s.start: s for r in results for s in r.evidence}
    return ScoreResult(
        axis,
        b.score,
        widen(b.confidence, spread),
        tuple(spans[k] for k in sorted(spans)),
        version,
        calibrated=all(r.calibrated for r in results),
        disagreement=spread,
    )


def blend_llm_first(axis: AxisId, results: Sequence[ScoreResult], version: str) -> ScoreResult:
    """The blend of `results` (the prior first, then the text scorers) on `axis`: the prior
    and the LLM components when any LLM answered; else the prior and the classifiers, which
    stand in while the LLM budget is spent or a call failed; else the prior alone (#694).
    The LLM components are the judges whose disagreement is stored."""
    prior, components = results[0], results[1:]
    llm = [r for r in components if not is_classifier(r.scorer_version)]
    classifiers = [r for r in components if is_classifier(r.scorer_version)]
    basis: Basis = "llm" if llm else "classifier" if classifiers else "prior"
    used = llm or classifiers
    blended = blend_axis(axis, [prior, *used], version, judges=llm)
    return replace(blended, basis=basis)


def blend_versions(prior: SourcePriorScorer, registry: ScorerRegistry) -> dict[AxisId, str]:
    return {
        axis: blend_version([prior.version, *(s.version for s in registry.enabled(axis))])
        for axis in AXIS_IDS
    }


async def score_pending(
    store: ScoreStore,
    prior: SourcePriorScorer,
    registry: ScorerRegistry,
    *,
    now: datetime,
    limit: int,
    concurrency: int = 8,
    max_attempts: int = MAX_SCORE_ATTEMPTS,
    retry_delay: timedelta = SCORE_RETRY_DELAY,
    custom_budget: DailyBudget | None = None,
    custom_cap: int | None = None,
    batched: Sequence[str] | None = None,
) -> ScoreRunResult:
    """Score a batch of pending articles. While `custom_budget` is spent (or paused),
    articles of custom sources are not picked, so they neither cost money nor take the
    batch's places from curated ones (#315); they are scored once it opens again.

    Articles of custom sources are scored once, like any other, and the scores are shared
    by every reader following the source. With `custom_cap`, each custom source gets at
    most that many articles scored per UTC day (#314); the others stay unscored and are
    picked on a later day while still within `SCORE_WINDOW`. Places are taken for the
    whole picked batch before scoring, so an article stopped by the rate limit or the
    budget keeps its place for that day and is retried without taking another. The LLM
    cost of a custom source's articles is recorded per day and source
    (`worker.budget.scoring_source`).

    With `batched` (the versions of the batching LLM scorers), articles of custom sources go
    through the Batch API (`worker.batch_step`, #888, #911): they are picked once a batch of
    any of them answered, and those scorers then read the stored answers and never call in
    real time for them. A scorer whose batch has not answered yet waits like one over
    budget, so the blend of those that did stands until the full blend follows."""
    batched = list(batched) if batched else None
    versions = blend_versions(prior, registry)
    curated_only = False
    if custom_budget is not None:
        try:
            await custom_budget.check()
        except BudgetExhausted:
            curated_only = True
    articles = await store.pending_scores(
        versions,
        fetched_after=now - SCORE_WINDOW,
        now=now,
        max_attempts=max_attempts,
        limit=limit,
        curated_only=curated_only,
        custom_cap=custom_cap,
        batched=batched,
    )
    custom = [a.id for a in articles if not a.curated]
    if custom_cap is not None and custom:
        await store.take_score_places(custom, day=now.astimezone(UTC).date())
    gate = asyncio.Semaphore(concurrency)
    over_budget: set[tuple[str, AxisId]] = set()
    rate_limited: set[tuple[str, AxisId]] = set()

    async def run(article: PendingArticle, axis: AxisId) -> tuple[list[ScoreResult], bool] | None:
        """Rows to store and whether every scorer answered; None = nothing to store."""
        # Tags this article's LLM calls with its custom source. Reset afterwards so the
        # tag never leaks, even when `run` is awaited outside its own task.
        token = scoring_source.set(None if article.curated else article.source_id)
        only = batch_only.set(batched is not None and not article.curated)
        try:
            return await score_axis(article, axis)
        finally:
            batch_only.reset(only)
            scoring_source.reset(token)

    async def score_axis(
        article: PendingArticle, axis: AxisId
    ) -> tuple[list[ScoreResult], bool] | None:
        text = score_text(article)
        calibrated = is_calibrated(article.country, article.language)
        results = [prior.prior(article.source, axis=axis, article_kind="news", now=now)]
        complete = True
        for scorer in registry.enabled(axis):
            try:
                async with gate:
                    r = await scorer.score(
                        text, language=article.language, country=article.country, axis=axis
                    )
                check_score(r, text=text, axis=axis, scorer_version=scorer.version)
            except RateLimited:
                rate_limited.add((article.id, axis))
                complete = False
                continue
            except BudgetExhausted:
                # Scored in full on the next UTC day (pending_scores is newest first); a
                # blend of the scorers that did answer stands until then (#523).
                over_budget.add((article.id, axis))
                complete = False
                continue
            except Exception:
                log.exception("scoring article %s on %s with %s failed", article.id, axis,
                              scorer.version)  # fmt: skip
                complete = False
                continue
            if is_classifier(r.scorer_version) and r.confidence == 0:
                continue  # not covered (a language it was not trained on): no component
            results.append(r)
        if not complete and len(results) == 1:
            return None  # no text scorer answered
        version = versions[axis] if complete else blend_version([r.scorer_version for r in results])
        # A component is calibrated only where a labelled set exists for the article.
        results = [replace(r, calibrated=r.calibrated and calibrated) for r in results]
        blended = blend_llm_first(axis, results, version)
        return [*results, blended], complete

    jobs = [(a, axis) for a in articles for axis in a.axes]
    outcomes = await asyncio.gather(*(run(a, axis) for a, axis in jobs))
    by_article: dict[str, list[ScoreResult]] = {}
    failures: list[tuple[str, AxisId, str]] = []
    waiting = over_budget | rate_limited  # tried again later without counting an attempt
    scored = partial = 0
    for (article, axis), outcome in zip(jobs, outcomes, strict=True):
        if outcome is not None:
            rows, complete = outcome
            by_article.setdefault(article.id, []).extend(rows)
            scored += complete
            partial += not complete
        if (outcome is None or not outcome[1]) and (article.id, axis) not in waiting:
            failures.append((article.id, axis, versions[axis]))
    for article_id, rows in by_article.items():
        await store.save_scores(article_id, rows)
        # Component rows of the LLMs only: not the prior, the blends or the classifiers.
        answers = [r.categories for r in rows if is_llm(r.scorer_version)]
        if categories := majority(answers):
            try:
                await store.save_categories(article_id, categories)
            except Exception:
                log.exception("storing the categories of article %s failed", article_id)
    if failures:
        await store.record_score_failures(failures, now=now, delay=retry_delay)
    return ScoreRunResult(
        articles=len(articles),
        scored=scored,
        failed=len(jobs) - scored - len(waiting),
        partial=partial,
        over_budget=len(over_budget - rate_limited),
        rate_limited=len(rate_limited),
    )
