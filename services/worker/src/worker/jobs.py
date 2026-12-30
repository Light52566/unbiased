"""Background job runner (arq on Redis).

Run with: `uv run arq worker.jobs.WorkerSettings`.
Pipeline: fetch_feeds -> embed_articles -> score_articles, cluster_articles
-> categorise_articles; run_custom_batches sends custom-source articles to the Batch API;
merge_open_events, then delete_quiet_events, nightly.
"""

import asyncio
import importlib.util
import logging
from dataclasses import asdict
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, ClassVar

import httpcore
import httpx
from arq.connections import RedisSettings
from arq.cron import CronJob, cron
from psycopg_pool import AsyncConnectionPool

from worker.batch_step import BatchAnswers, BatchStore, run_batches
from worker.budget import (
    MemorySpendLedger,
    PostgresSpendLedger,
    SpendLedger,
    custom_sources_budget,
    daily_budget,
    primary_budget,
    score_slots,
    secondary_budget,
)
from worker.categorise import CategoriseResult, SectionMatcher, categories_file, categorise
from worker.category_classifier import classify_categories, load_category_model
from worker.classifier_scorer import ClassifierScorer
from worker.cluster import cluster_pending
from worker.config import Settings, get_settings
from worker.embed import MODEL_VERSION, BgeM3Embedder, Embedder, EmbedResult, embed_pending
from worker.extract import Extractor, ExtractStatus, NoTitle, PageFetchError
from worker.fetch import FeedFetcher, FetchStatus, FetchStore, RawItem, Source
from worker.gemini_scorer import build_gemini_scorer
from worker.heartbeat import HeartbeatStore
from worker.llm_scorer import LLMRubricScorer, MemoryCache, ResponseCache, build_llm_scorer
from worker.merge import merge_events
from worker.monitoring import check_in, init_monitoring
from worker.netguard import GuardedTransport, Resolver, system_resolver
from worker.prior import SourcePriorScorer
from worker.prune import (
    prune_client_activity,
    prune_feedback,
    prune_fetch_outcomes,
    prune_quiet_events,
    prune_snippets,
    prune_usage_events,
)
from worker.rate_limit import RateGate
from worker.response_cache import RedisCache, RedisLike
from worker.score_step import SCORE_WINDOW, score_pending
from worker.scoring import AXIS_IDS, DummyScorer, ScorerRegistry
from worker.store import (
    PostgresArticleStore,
    PostgresBatchStore,
    PostgresCategoryStore,
    PostgresClassifierCategoryStore,
    PostgresClusterStore,
    PostgresEmbedStore,
    PostgresFetchStore,
    PostgresHeartbeatStore,
    PostgresMergeStore,
    PostgresPruneStore,
    PostgresScoreStore,
)
from worker.topics import TopicFilter, load_topics, parse_skip_topics, topics_file

log = logging.getLogger(__name__)

# Error tracking for failed jobs (Sentry's arq integration). Off unless SENTRY_DSN is set.
init_monitoring("worker-jobs")

#: Sources are due every 15 minutes at the earliest, so checking every 5 is enough.
FETCH_EVERY_MINUTES = 5
HTTP_TIMEOUT = httpx.Timeout(20.0, connect=10.0)
#: Items extracted per run. At 8 pages at once and a 20 s timeout this fits in the
#: job's time limit even when every page is slow; the rest wait for the next run.
EXTRACT_BATCH = 100
#: Articles embedded per run; title + lead on CPU fits well inside the time limit.
EMBED_BATCH = 128
#: Articles scored per run: 3 axes each, 8 LLM calls at once, inside the time limit.
SCORE_BATCH = 40
#: Batches are collected (and, every CUSTOM_BATCH_HOURS, sent) at these minutes (#888).
BATCH_MINUTES = {11, 26, 41, 56}
#: Articles put in events per run: two small queries each, well inside the time limit.
CLUSTER_BATCH = 500
#: The nightly event merge runs at 03:31 UTC (minute 1 avoids the 5-minute jobs' slots).
MERGE_HOUR_UTC = 3
MERGE_MINUTE = 31
#: Quiet events are deleted nightly at 03:36 UTC, after the merge.
PRUNE_MINUTE = 36
#: A page that fails transiently is retried after 10, 20, 40 and 80 minutes; the
#: fifth attempt gives up on the page and keeps the feed's title and summary.
EXTRACT_RETRY_DELAY = timedelta(minutes=10)
MAX_EXTRACT_ATTEMPTS = 5
#: `extract_pending`'s outcome for an item dropped because it has no title (`NoTitle`).
UNTITLED = "untitled"


async def ping(ctx: dict[str, Any]) -> str:
    """Placeholder job proving the runner is wired up."""
    return "pong"


async def extract_pending(
    store: FetchStore,
    extractor: Extractor,
    *,
    limit: int = EXTRACT_BATCH,
    concurrency: int = 8,
    retry_delay: timedelta = EXTRACT_RETRY_DELAY,
    topics: TopicFilter | None = None,
    unscored: TopicFilter | None = None,
    now: datetime | None = None,
) -> dict[str, int]:
    """Turn raw items that have not been extracted yet into articles, newest first.

    An item is marked extracted only once its article (or the one it duplicates) is
    stored, so items that fail are retried on the next run. A transient page failure
    (timeout, 5xx, 429) defers the item by `retry_delay`, doubling per attempt; the
    last of `MAX_EXTRACT_ATTEMPTS` keeps the feed summary instead. An item with no
    title in the feed or on its page is marked extracted without an article. Items
    published more than `SCORE_WINDOW` before `now` would never be scored, so they
    are marked extracted with no article (#606).

    An item whose URL path or feed categories match a skipped topic (`topics`) is
    marked extracted without fetching its page or storing an article. One that matches
    an `unscored` topic instead (and no skipped one) is stored with that topic in
    `unscored_topic`, so the score step never spends LLM budget on it (#846).
    """
    now = now or datetime.now(UTC)
    pending = await store.pending_items(limit, published_after=now - SCORE_WINDOW)
    gate = asyncio.Semaphore(concurrency)

    async def extract(item: RawItem, source: Source) -> ExtractStatus | str | None:
        topic = topics.match(item.url, item.categories) if topics else None
        if topic:
            log.info("dropping %s: off-topic (%s)", item.url, topic)
            await store.mark_extracted(item)
            return ExtractStatus.OFF_TOPIC
        keep_unscored = unscored.match(item.url, item.categories) if unscored else None
        async with gate:
            retry = item.extract_attempts + 1 < MAX_EXTRACT_ATTEMPTS
            try:
                result = await extractor.extract_item(
                    item, source, retry_transient=retry, unscored_topic=keep_unscored
                )
            except PageFetchError as exc:
                log.info("extracting %s deferred: %s", item.url, exc)
                await store.defer_extract(item, retry_delay * 2**item.extract_attempts)
                return None
            except NoTitle as exc:
                log.info("dropping %s: %s", item.url, exc)
                await store.mark_extracted(item)
                return UNTITLED
            await store.mark_extracted(item)
            return result.status

    results = await asyncio.gather(*(extract(i, s) for i, s in pending), return_exceptions=True)
    for (item, _), result in zip(pending, results, strict=True):
        if isinstance(result, BaseException):
            log.warning("extracting %s failed: %r", item.url, result)
    return {
        "new_articles": sum(r is ExtractStatus.NEW for r in results),
        "duplicate_articles": sum(r is ExtractStatus.DUPLICATE for r in results),
        "extract_off_topic": sum(r is ExtractStatus.OFF_TOPIC for r in results),
        "extract_deferred": sum(r is None for r in results),
        "extract_untitled": sum(r == UNTITLED for r in results),
        "extract_failed": sum(isinstance(r, BaseException) for r in results),
    }


async def fetch_feeds(ctx: dict[str, Any]) -> dict[str, int]:
    """Cron job: fetch every source whose next fetch time has come, then extract new items."""
    fetcher: FeedFetcher = ctx["fetcher"]
    sources = await fetcher.store.list_sources()
    results = await fetcher.fetch_due(sources)
    ok = (FetchStatus.OK, FetchStatus.NOT_MODIFIED)
    extracted = await extract_pending(
        fetcher.store,
        ctx["extractor"],
        concurrency=fetcher.max_concurrency,
        topics=ctx.get("topics"),
        unscored=ctx.get("unscored_topics"),
        now=fetcher.clock(),
    )
    # Proof of life for GET /health/worker; only a run that got this far counts.
    heartbeats: HeartbeatStore | None = ctx.get("heartbeats")
    if heartbeats is not None:
        await heartbeats.beat("fetch_feeds")
    # Sentry cron monitor for the worker, API and database (#960); off without SENTRY_DSN.
    await check_in(ctx.get("api_url"))
    return {
        "fetched": len(results),
        "failed": sum(r.status not in ok for r in results),
        "new_items": sum(r.new_items for r in results),
        **extracted,
    }


async def embed_articles(ctx: dict[str, Any]) -> dict[str, int]:
    """Cron job: embed articles with no vector, or one from another model version.

    The result counts failures (`failed`) and articles given up on (`gave_up`) for alerting.
    """
    embedder: Embedder | None = ctx["embedder"]
    if embedder is None:
        return asdict(EmbedResult())
    store = PostgresEmbedStore(ctx["pool"])
    return asdict(await embed_pending(store, embedder, limit=EMBED_BATCH))


async def score_articles(ctx: dict[str, Any]) -> dict[str, int]:
    """Cron job: score new articles on every axis, blend the signals and store them.
    Axes that keep failing are retried with back-off, at most SCORE_MAX_ATTEMPTS times.
    Articles are categorised first, so a new story in one of UNSCORED_TOPICS is not scored."""
    try:
        await _categorise(ctx)
    except Exception:
        # Better to score a few sports stories than to stop scoring.
        log.exception("categorising before scoring failed")
    store = PostgresScoreStore(ctx["pool"])
    result = await score_pending(
        store,
        SourcePriorScorer(),
        ctx["scorers"],
        now=datetime.now(UTC),
        limit=SCORE_BATCH,
        max_attempts=get_settings().score_max_attempts,
        custom_budget=ctx.get("custom_budget"),
        custom_cap=get_settings().custom_source_daily_articles,
        batched=[s.version for s in ctx.get("batch_scorers", [])],
    )
    return asdict(result)


async def run_custom_batches(ctx: dict[str, Any]) -> dict[str, int]:
    """Cron job: collect ended Batch API runs for custom sources, and send the pending
    custom-source articles as a new batch per LLM scorer once CUSTOM_BATCH_HOURS have
    passed (#888, #911). The result adds up the scorers' counts."""
    settings = get_settings()
    total: dict[str, int] = {}
    for scorer in ctx.get("batch_scorers", []):
        try:
            result = await run_batches(
                PostgresBatchStore(ctx["pool"]),
                scorer,
                SourcePriorScorer(),
                ctx["scorers"],
                now=datetime.now(UTC),
                every=timedelta(hours=settings.custom_batch_hours),
                discount=settings.llm_batch_discount,
                budget=ctx.get("custom_budget"),
                custom_cap=settings.custom_source_daily_articles,
                max_attempts=settings.score_max_attempts,
            )
        except Exception:
            # One provider being down must not hold the other's batches back.
            log.exception("custom-source batches of %s failed", scorer.model)
            continue
        for k, v in asdict(result).items():
            total[k] = total.get(k, 0) + v
    return total


async def cluster_articles(ctx: dict[str, Any]) -> dict[str, int]:
    """Cron job: put each newly embedded article in the nearest open event above
    CLUSTER_SIMILARITY_THRESHOLD, or open a new event for it. Articles published more
    than CLUSTER_WINDOW ago are left out (#620)."""
    result = await cluster_pending(
        PostgresClusterStore(ctx["pool"]),
        model_version=MODEL_VERSION,
        threshold=get_settings().cluster_similarity_threshold,
        limit=CLUSTER_BATCH,
        now=datetime.now(UTC),
    )
    return asdict(result)


async def categorise_articles(ctx: dict[str, Any]) -> dict[str, int]:
    """Cron job: tag articles with the reader-facing categories, from their outlet's
    section or their event's other articles (`worker.categorise`). The first run after a
    start covers every stored article, later runs the recent ones. With CATEGORY_MODEL_DIR
    set, the category model then tags recent stories that are still untagged and have no
    LLM score (`worker.category_classifier`)."""
    out = asdict(await _categorise(ctx))
    model = ctx.get("category_model")
    if model is not None:
        # After the section and event pass, so it only sees stories they left untagged;
        # the next run's pass drops the event rows of stories it tagged.
        classified = await classify_categories(
            PostgresClassifierCategoryStore(ctx["pool"]), model, now=datetime.now(UTC)
        )
        out |= {f"classifier_{k}": v for k, v in asdict(classified).items()}
    return out


async def _categorise(ctx: dict[str, Any]) -> CategoriseResult:
    """The section and event pass of `categorise_articles`. Articles it finds in one of
    UNSCORED_TOPICS are marked, which covers sections the extract step's short term list
    (`topics.yaml`) misses, such as /deportes/ or /calcio/."""
    store = PostgresCategoryStore(ctx["pool"])
    everything = not ctx.get("categories_backfilled", False)
    result = await categorise(
        store, ctx["categories"], now=datetime.now(UTC), everything=everything
    )
    ctx["categories_backfilled"] = True
    if topics := parse_skip_topics(get_settings().unscored_topics):
        await store.mark_unscored(topics)
    return result


async def merge_open_events(ctx: dict[str, Any]) -> dict[str, int]:
    """Nightly cron job: merge open events whose centroids reach EVENT_MERGE_THRESHOLD
    and that share EVENT_MERGE_MIN_SHARED_ENTITIES named entities (`worker.merge`)."""
    settings = get_settings()
    result = await merge_events(
        PostgresMergeStore(ctx["pool"]),
        model_version=MODEL_VERSION,
        now=datetime.now(UTC),
        threshold=settings.event_merge_threshold,
        min_shared=settings.event_merge_min_shared_entities,
    )
    return asdict(result)


async def delete_quiet_events(ctx: dict[str, Any]) -> dict[str, int]:
    """Nightly cron job: delete events last seen more than CLUSTER_WINDOW ago, with their
    `event_articles` rows and the redirects into them; articles stay (`worker.prune`).
    Also deletes daily fetch outcomes older than 90 days, and client activity and pasted
    snippets older than their retention periods in the privacy policy (#733), and feedback
    sent without an account older than its own (#904), and usage events older than
    USAGE_EVENT_RETENTION_DAYS (#320)."""
    settings = get_settings()
    store, now = PostgresPruneStore(ctx["pool"]), datetime.now(UTC)
    deleted = await prune_quiet_events(store, now=now)
    outcomes = await prune_fetch_outcomes(store, now=now)
    activity = await prune_client_activity(
        store, now=now, retention=timedelta(days=settings.client_activity_retention_days)
    )
    snippets = await prune_snippets(
        store, now=now, retention=timedelta(days=settings.snippet_retention_days)
    )
    feedback = await prune_feedback(
        store, now=now, retention=timedelta(days=settings.feedback_retention_days)
    )
    usage = await prune_usage_events(
        store, now=now, retention=timedelta(days=settings.usage_event_retention_days)
    )
    return {
        "deleted": deleted,
        "fetch_outcomes_deleted": outcomes,
        "client_activity_deleted": activity,
        "snippets_deleted": snippets,
        "feedback_deleted": feedback,
        "usage_events_deleted": usage,
    }


def build_scorers(
    settings: Settings,
    ledger: SpendLedger | None = None,
    redis: RedisLike | None = None,
    batches: BatchStore | None = None,
) -> ScorerRegistry:
    """Text scorers to run: the dummy scorer when SCORER=dummy, else the Claude rubric
    scorer when ANTHROPIC_API_KEY is set and the Gemini one when GEMINI_API_KEY is set.
    Both share one LLM_DAILY_BUDGET_USD cap when set (spend kept in `ledger`) and one
    response cache: on `redis` when given, so answers survive a restart, else in memory.
    With `batches`, a cache miss falls back to the stored Batch API answers (#888)."""
    registry = ScorerRegistry()
    if settings.scorer == "dummy":
        log.warning("SCORER=dummy; articles get placeholder scores, not real bias measures")
        registry.enable(DummyScorer())
        return registry
    ledger = ledger or MemorySpendLedger()
    # With both keys each family gets its own share of the cap, counted on its own spend
    # (#583); with one key it may use the whole cap.
    both = bool(settings.anthropic_api_key and settings.gemini_api_key)
    # The score step spends the budget in slots through the day when set (#604).
    slots = score_slots(settings)
    budget = (
        primary_budget(settings, ledger, slots) if both else daily_budget(settings, ledger, slots)
    )
    # Keys start with the scorer version, so both families can share one cache.
    cache: ResponseCache = RedisCache(redis) if redis is not None else MemoryCache()
    if batches is not None:
        cache = BatchAnswers(cache, batches)
    if settings.anthropic_api_key:
        gate = RateGate(settings.llm_input_tokens_per_minute)
        registry.enable(build_llm_scorer(settings, cache=cache, budget=budget, gate=gate))
    else:
        log.warning("ANTHROPIC_API_KEY not set; no Claude rubric scorer")
    if settings.gemini_api_key:
        gemini_budget = secondary_budget(settings, ledger, slots) if both else budget
        registry.enable(build_gemini_scorer(settings, cache=cache, budget=gemini_budget))
    if not (settings.anthropic_api_key or settings.gemini_api_key):
        log.warning("no LLM API key set; scoring with the source prior only")
    enable_classifiers(registry, settings.classifier_model_dirs)
    return registry


def batch_scorers(settings: Settings, registry: ScorerRegistry) -> list[LLMRubricScorer]:
    """The scorers that send custom-source articles through their Batch API: Claude's
    (#888) and Gemini's (#911), when CUSTOM_BATCH_HOURS is above 0. Empty = custom-source
    articles are scored in real time."""
    if settings.custom_batch_hours <= 0:
        return []
    found: dict[str, LLMRubricScorer] = {}
    for axis in AXIS_IDS:
        for scorer in registry.enabled(axis):
            if isinstance(scorer, LLMRubricScorer) and scorer.batchable:
                found.setdefault(scorer.version, scorer)
    return list(found.values())


def enable_classifiers(registry: ScorerRegistry, model_dirs: str) -> None:
    """Enable a trained classifier per folder in `model_dirs` (CLASSIFIER_MODEL_DIRS) on
    the axes it scores. One that fails to load is logged and skipped, so a bad model
    folder never stops the LLM scorers."""
    for raw in model_dirs.split(","):
        if not raw.strip():
            continue
        path = Path(raw.strip())
        try:
            scorer = ClassifierScorer(path)
            registry.enable(scorer)
        except Exception:
            log.exception("classifier in %s not loaded; scoring without it", path)
            continue
        if scorer.axes:
            log.info("classifier %s on %s for %s", scorer.version, ", ".join(sorted(scorer.axes)),
                     ", ".join(sorted(scorer.languages)))  # fmt: skip
        else:
            log.warning("classifier %s beat the baseline on no axis; not used", scorer.version)


def guarded_client(
    resolve: Resolver = system_resolver, *, backend: httpcore.AsyncNetworkBackend | None = None
) -> httpx.AsyncClient:
    """An HTTP client that connects only to addresses checked as public (`netguard`).

    A connection refused that way raises `BlockedURL`, which `FeedFetcher` and
    `Extractor` already treat as a blocked fetch. Redirects are not followed: the
    fetcher and extractor follow them by hand so each hop is checked.
    """
    return httpx.AsyncClient(
        timeout=HTTP_TIMEOUT, transport=GuardedTransport(resolve, backend=backend)
    )


async def startup(ctx: dict[str, Any]) -> None:
    settings = get_settings()
    pool: AsyncConnectionPool[Any] = AsyncConnectionPool(
        settings.database_url, min_size=1, max_size=settings.fetch_concurrency, open=False
    )
    await pool.open()
    # Feeds, robots.txt (also of article hosts, via `fetcher.allowed`) and pages all
    # use clients that connect only to the public addresses they just checked, so a
    # host cannot pass `check_public_url` and then rebind to an internal address.
    client = guarded_client()
    ctx["pool"], ctx["http"] = pool, client
    # One fetcher for the life of the worker keeps its robots.txt cache warm.
    fetcher = FeedFetcher(
        client, PostgresFetchStore(pool), max_concurrency=settings.fetch_concurrency
    )
    ctx["fetcher"] = fetcher
    ctx["heartbeats"] = PostgresHeartbeatStore(pool)
    ctx["api_url"] = settings.api_internal_url
    # Page fetches share the fetcher's robots.txt cache.
    page_client = guarded_client()
    ctx["page_http"] = page_client
    ctx["extractor"] = Extractor(page_client, PostgresArticleStore(pool), allowed=fetcher.allowed)
    # Off-topic stories (SKIP_TOPICS) are dropped before any page fetch or LLM call.
    # Stories of UNSCORED_TOPICS (sports) are stored but never scored (#846).
    known_topics = load_topics(topics_file())
    ctx["topics"] = TopicFilter.build(known_topics, parse_skip_topics(settings.skip_topics))
    ctx["unscored_topics"] = TopicFilter.build(
        known_topics, parse_skip_topics(settings.unscored_topics)
    )
    ctx["categories"] = SectionMatcher.build(load_topics(categories_file()))
    ctx["category_model"] = load_category_model(
        settings.category_model_dir, min_accuracy=settings.category_min_accuracy
    )
    # One embedder for the life of the worker keeps the model in memory between runs.
    ctx["embedder"] = None
    if importlib.util.find_spec("sentence_transformers"):
        ctx["embedder"] = BgeM3Embedder()
    else:
        log.warning("sentence-transformers missing (uv group `embed`); articles stay unembedded")
    # LLM answers are cached in arq's Redis, so a restart does not pay for them again.
    ledger = PostgresSpendLedger(pool)
    batches = PostgresBatchStore(pool) if settings.custom_batch_hours > 0 else None
    ctx["scorers"] = build_scorers(settings, ledger, ctx["redis"], batches)
    ctx["batch_scorers"] = batch_scorers(settings, ctx["scorers"])
    # Custom sources pause before curated feeds once the day's spend nears the cap (#315).
    ctx["custom_budget"] = custom_sources_budget(settings, ledger, score_slots(settings))


async def shutdown(ctx: dict[str, Any]) -> None:
    await ctx["http"].aclose()
    await ctx["page_http"].aclose()
    await ctx["pool"].close()


class WorkerSettings:
    functions: ClassVar[list[Any]] = [ping]
    cron_jobs: ClassVar[list[CronJob]] = [
        cron(
            fetch_feeds,
            minute=set(range(0, 60, FETCH_EVERY_MINUTES)),
            # Finish before the next run; sources cut off are still due next time.
            timeout=timedelta(minutes=FETCH_EVERY_MINUTES - 1),
            run_at_startup=True,
        ),
        cron(
            embed_articles,
            # Offset from fetch_feeds so its new articles are usually stored by then.
            minute=set(range(2, 60, FETCH_EVERY_MINUTES)),
            timeout=timedelta(minutes=FETCH_EVERY_MINUTES - 1),
        ),
        cron(
            score_articles,
            # After fetch_feeds has extracted the run's new articles.
            minute=set(range(3, 60, FETCH_EVERY_MINUTES)),
            timeout=timedelta(minutes=FETCH_EVERY_MINUTES - 1),
        ),
        cron(
            cluster_articles,
            # After embed_articles has stored the run's new vectors.
            minute=set(range(4, 60, FETCH_EVERY_MINUTES)),
            timeout=timedelta(minutes=FETCH_EVERY_MINUTES - 1),
        ),
        cron(
            categorise_articles,
            # Half a minute after cluster_articles, so articles without a section can follow
            # their event; minute 1 is left to the nightly jobs.
            minute=set(range(4, 60, FETCH_EVERY_MINUTES)),
            second=30,
            timeout=timedelta(minutes=FETCH_EVERY_MINUTES - 1),
        ),
        cron(
            merge_open_events,
            # Nightly, at the quietest hour for the launch regions.
            hour={MERGE_HOUR_UTC},
            minute={MERGE_MINUTE},
            timeout=timedelta(minutes=30),
        ),
        cron(
            delete_quiet_events,
            hour={MERGE_HOUR_UTC},
            minute={PRUNE_MINUTE},
            timeout=timedelta(minutes=FETCH_EVERY_MINUTES - 1),
        ),
        cron(
            run_custom_batches,
            # Off the 5-minute jobs' slots and the nightly jobs' minutes.
            minute=BATCH_MINUTES,
            timeout=timedelta(minutes=FETCH_EVERY_MINUTES - 1),
        ),
    ]
    on_startup = startup
    on_shutdown = shutdown
    redis_settings = RedisSettings.from_dsn(get_settings().redis_url)
