"""Score step: blending, versioning and storage, with a mocked LLM and Turkish text."""

import itertools
import json
import math
import uuid
from collections import Counter
from collections.abc import Mapping, Sequence
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta
from typing import Any

import pytest
from fake_llm import FakeClient, fake_scorer
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool
from pydantic import ValidationError

from worker.blend import blend, blend_version, uncertainty_band
from worker.budget import DailyBudget, MemorySpendLedger, PostgresSpendLedger
from worker.categorise import SectionMatcher, categories_file
from worker.config import Settings
from worker.jobs import build_scorers, score_articles
from worker.prior import PriorRating, SourceContext, SourcePriorScorer
from worker.score_step import (
    SCORE_RETRY_DELAY,
    PendingArticle,
    ScoreStore,
    blend_versions,
    score_pending,
)
from worker.scoring import AXIS_IDS, AxisId, DummyScorer, ScoreResult, ScorerRegistry
from worker.store import PostgresScoreStore
from worker.topics import load_topics

NOW = datetime(2026, 12, 9, 21, 0, tzinfo=UTC)
TR_SOURCE = SourceContext(
    country="TR",
    language="tr",
    kind="newspaper",
    prior_ratings=(PriorRating("AllSides", "Lean Left", "economic"),),
)
TR_TITLE = "Merkez Bankası faizi sabit tuttu"
TR_TEXT = (
    "Merkez Bankası politika faizini yüzde 45'te sabit bıraktı. "
    "Muhalefet kararın emekçilerin alım gücünü eriteceğini söyledi."
)
#: What the fake LLM quotes: the scored text (title, then body) up to the first full stop.
FIRST_SENTENCE = f"{TR_TITLE}\n\n{TR_TEXT[: TR_TEXT.index('.') + 1]}"


class MemoryScoreStore:
    """Keeps `articles` in fetch order (oldest first) and hands them out newest first."""

    def __init__(self, articles: Sequence[PendingArticle]) -> None:
        self.articles = list(articles)
        self.rows: dict[tuple[str, str, str], ScoreResult] = {}
        self.categories: dict[str, list[str]] = {}
        #: (article id, axis, blend version) -> (failed attempts, next attempt time).
        self.attempts: dict[tuple[str, str, str], tuple[int, datetime]] = {}
        #: Article id -> the UTC day it took its custom source's scoring place (#314).
        self.score_day: dict[str, date] = {}
        #: Batch requests (#888): (article id, axis, scorer version) -> state.
        self.batch_state: dict[tuple[str, str, str], str] = {}

    def _held_back(self, key: tuple[str, str, str], now: datetime, max_attempts: int) -> bool:
        attempts, next_at = self.attempts.get(key, (0, now))
        return attempts >= max_attempts or next_at > now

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
        day = now.astimezone(UTC).date()
        taken = Counter(a.source_id for a in self.articles if self.score_day.get(a.id) == day)
        pending = []
        for a in reversed(self.articles):
            if (curated_only and not a.curated) or (to_batch and a.curated):
                continue
            answered = {k for k, v in self.batch_state.items() if v == "answered"}
            if (
                batched
                and not a.curated
                and not any((a.id, axis, v) in answered for axis in AXIS_IDS for v in batched)
            ):
                continue
            missing = tuple(
                axis
                for axis, v in blend_versions.items()
                if (a.id, axis, v) not in self.rows
                and not self._held_back((a.id, axis, v), now, max_attempts)
                and self.batch_state.get((a.id, axis, to_batch or ""), "failed") == "failed"
            )
            if not missing:
                continue
            if custom_cap is not None and not a.curated and a.id not in self.score_day:
                if taken[a.source_id] >= custom_cap:
                    continue
                taken[a.source_id] += 1
            pending.append(PendingArticle(**{**a.__dict__, "axes": missing}))
        return pending[:limit]

    async def take_score_places(self, article_ids: Sequence[str], *, day: date) -> None:
        for id_ in article_ids:
            self.score_day.setdefault(id_, day)

    async def record_score_failures(
        self, failures: Sequence[tuple[str, AxisId, str]], *, now: datetime, delay: timedelta
    ) -> None:
        for key in failures:
            attempts, _ = self.attempts.get(key, (0, now))
            self.attempts[key] = (attempts + 1, now + delay * 2**attempts)

    async def save_scores(self, article_id: str, results: Sequence[ScoreResult]) -> int:
        new = 0
        for r in results:
            key = (article_id, r.axis, r.scorer_version)
            if key not in self.rows:
                self.rows[key] = r
                new += 1
        return new

    async def save_categories(self, article_id: str, topic_ids: Sequence[str]) -> None:
        self.categories[article_id] = list(topic_ids)


def tr_article(id_: str = "tr-1", title: str = TR_TITLE) -> PendingArticle:
    return PendingArticle(id_, title, None, TR_TEXT, "tr", "TR", TR_SOURCE, AXIS_IDS)


#: Title of an article the fake LLM never answers usably.
BROKEN_TITLE = "Bozuk haber"


def fail_broken_reply(request: dict[str, Any]) -> str:
    if BROKEN_TITLE in request["messages"][0]["content"]:
        return "not json"
    return json.dumps({"score": 0.1, "confidence": 0.5, "evidence": [], "rationale": "."})


def llm_registry(client: FakeClient | None = None) -> ScorerRegistry:
    registry = ScorerRegistry()
    registry.enable(fake_scorer(client))
    return registry


def test_blend_weights_by_inverse_variance() -> None:
    # Confidence 0.6 is variance 2/3 (weight 1.5); 0.75 is variance 1/3 (weight 3).
    b = blend([(-0.35, 0.6), (0.4, 0.75)])
    assert b.score == pytest.approx((1.5 * -0.35 + 3 * 0.4) / 4.5)
    assert b.confidence == pytest.approx(4.5 / 5.5)
    # The blend is more certain than any one component.
    assert b.confidence > 0.75


def test_zero_confidence_components_drop_out() -> None:
    assert blend([(0.0, 0.0), (0.5, 0.7)]).score == pytest.approx(0.5)
    assert blend([(0.9, 0.0)]) == blend([])
    assert blend([]).confidence == 0.0


def test_uncertainty_band() -> None:
    assert uncertainty_band(0.2, 0.0) == (-1.0, 1.0)
    lo, hi = uncertainty_band(0.2, 0.8)
    assert lo == pytest.approx(0.2 - math.sqrt(0.25))
    assert hi == pytest.approx(0.7)
    assert uncertainty_band(0.9, 0.5) == pytest.approx((-0.1, 1.0))


def test_blend_version_names_the_component_set() -> None:
    assert blend_version(["a@1", "b@1"]) == blend_version(["b@1", "a@1"])
    assert blend_version(["a@1", "b@1"]) != blend_version(["a@1", "b@2"])
    assert blend_version(["a@1"]).startswith("blend@")


async def test_scores_turkish_article_on_every_axis_and_blends() -> None:
    client = FakeClient()
    registry = llm_registry(client)
    store = MemoryScoreStore([tr_article()])
    result = await score_pending(store, SourcePriorScorer(), registry, now=NOW, limit=10)
    assert (result.articles, result.scored, result.failed) == (1, 3, 0)
    assert len(client.messages.calls) == 3
    assert "Article language: tr" in client.messages.calls[0]["messages"][0]["content"]

    versions = blend_versions(SourcePriorScorer(), registry)
    llm = registry.enabled("economic")[0].version
    rows = store.rows
    # Prior, LLM and blend rows on each axis.
    assert len(rows) == 9
    prior = rows[("tr-1", "economic", SourcePriorScorer.version)]
    assert (prior.score, prior.confidence) == (-0.35, 0.6)
    blended = rows[("tr-1", "economic", versions["economic"])]
    assert blended.score == pytest.approx(blend([(-0.35, 0.6), (-0.4, 0.7)]).score)
    # The fake LLM quotes the first sentence; the evidence carries over to the blend.
    assert [e.quote for e in blended.evidence] == [FIRST_SENTENCE]
    assert blended.evidence[0].start == 0
    # No rating on the social axis: the neutral prior drops out of the blend.
    social = rows[("tr-1", "social", versions["social"])]
    assert (social.score, social.confidence) == pytest.approx((-0.4, 0.7))
    assert rows[("tr-1", "social", llm)].confidence == 0.7
    # No labelled set for Türkiye yet.
    assert not any(r.calibrated for r in rows.values())


async def test_rerun_keeps_old_versions_and_adds_new_ones() -> None:
    store = MemoryScoreStore([tr_article()])
    prior = SourcePriorScorer()
    await score_pending(store, prior, ScorerRegistry(), now=NOW, limit=10)
    before = dict(store.rows)
    assert len(before) == 6  # prior + blend per axis

    # Same scorers again: nothing pending, nothing written.
    again = await score_pending(store, prior, ScorerRegistry(), now=NOW, limit=10)
    assert again.articles == 0
    assert store.rows == before

    # Enabling a text scorer is a new blend version; the old rows stay as they were.
    registry = ScorerRegistry()
    registry.enable(DummyScorer())
    result = await score_pending(store, prior, registry, now=NOW, limit=10)
    assert result.scored == 3
    assert len(store.rows) == 12
    assert all(store.rows[k] == v for k, v in before.items())


async def test_failed_axis_is_left_for_a_later_run() -> None:
    def reply(request: dict[str, Any]) -> str:
        if "# Economic axis" in request["system"]:
            return "not json"
        return json.dumps({"score": 0.1, "confidence": 0.5, "evidence": [], "rationale": "."})

    registry = llm_registry(FakeClient(reply))
    store: ScoreStore = MemoryScoreStore([tr_article()])
    result = await score_pending(store, SourcePriorScorer(), registry, now=NOW, limit=10)
    assert (result.scored, result.failed) == (2, 1)
    versions = blend_versions(SourcePriorScorer(), registry)

    async def pending_at(now: datetime) -> list[tuple[AxisId, ...]]:
        found = await store.pending_scores(
            versions, fetched_after=NOW, now=now, max_attempts=4, limit=10
        )
        return [a.axes for a in found]

    # Backed off for 10 minutes, then pending again.
    assert await pending_at(NOW) == []
    assert await pending_at(NOW + SCORE_RETRY_DELAY) == [("economic",)]


async def test_failing_articles_cannot_block_new_ones() -> None:
    # More permanently failing articles than one batch holds, then a fresh one.
    broken = [tr_article(f"broken-{i}", BROKEN_TITLE) for i in range(3)]
    store = MemoryScoreStore([*broken, tr_article("fresh")])
    registry = llm_registry(FakeClient(fail_broken_reply))
    for _ in range(2):
        await score_pending(store, SourcePriorScorer(), registry, now=NOW, limit=2)
    versions = blend_versions(SourcePriorScorer(), registry)
    assert all(("fresh", axis, versions[axis]) in store.rows for axis in AXIS_IDS)


async def test_always_failing_article_is_attempted_at_most_max_attempts_times() -> None:
    client = FakeClient(fail_broken_reply)
    registry = llm_registry(client)
    store = MemoryScoreStore([tr_article("broken", BROKEN_TITLE)])
    now, max_attempts = NOW, 3
    runs: list[datetime] = []
    # A run every 5 minutes for two hours, as the cron job does.
    for _ in range(24):
        result = await score_pending(
            store, SourcePriorScorer(), registry, now=now, limit=10, max_attempts=max_attempts
        )
        if result.articles:
            runs.append(now)
        now += timedelta(minutes=5)
        # A healthy article arriving later is still scored.
        if len(store.articles) == 1 and len(runs) == max_attempts:
            store.articles.append(tr_article("fresh"))

    broken_calls = [c for c in client.messages.calls if BROKEN_TITLE in str(c["messages"])]
    assert len(broken_calls) == max_attempts * len(AXIS_IDS)
    # Attempts back off: 10, then 20 minutes apart.
    assert [b - a for a, b in itertools.pairwise(runs[:max_attempts])] == [
        SCORE_RETRY_DELAY,
        2 * SCORE_RETRY_DELAY,
    ]
    versions = blend_versions(SourcePriorScorer(), registry)
    assert all(("fresh", axis, versions[axis]) in store.rows for axis in AXIS_IDS)
    assert not any(("broken", axis, versions[axis]) in store.rows for axis in AXIS_IDS)


async def test_new_scorer_version_gets_fresh_attempts() -> None:
    store = MemoryScoreStore([tr_article("broken", BROKEN_TITLE)])
    failing = llm_registry(FakeClient(fail_broken_reply))
    await score_pending(store, SourcePriorScorer(), failing, now=NOW, limit=10, max_attempts=1)
    assert (await score_pending(store, SourcePriorScorer(), failing, now=NOW, limit=10,
                                max_attempts=1)).articles == 0  # fmt: skip
    # Another component set is another blend version: the article is attempted again.
    registry = ScorerRegistry()
    registry.enable(DummyScorer())
    result = await score_pending(store, SourcePriorScorer(), registry, now=NOW, limit=10)
    assert result.scored == len(AXIS_IDS)


def test_llm_scorer_skipped_without_api_key() -> None:
    assert build_scorers(Settings(anthropic_api_key=None, scorer="llm")).enabled("economic") == []


@pytest.mark.parametrize("key", [None, "sk-test"])
def test_dummy_setting_enables_only_the_dummy_scorer(key: str | None) -> None:
    registry = build_scorers(Settings(anthropic_api_key=key, scorer="dummy"))
    for axis in AXIS_IDS:
        assert [s.version for s in registry.enabled(axis)] == ["dummy@1.0.0"]


async def test_dummy_scorer_runs_through_the_scoring_step() -> None:
    store = MemoryScoreStore([tr_article("a")])
    registry = build_scorers(Settings(scorer="dummy"))
    await score_pending(store, SourcePriorScorer(), registry, now=NOW, limit=10)
    versions = blend_versions(SourcePriorScorer(), registry)
    assert all(("a", axis, versions[axis]) in store.rows for axis in AXIS_IDS)
    assert all(("a", axis, "dummy@1.0.0") in store.rows for axis in AXIS_IDS)


def test_unknown_scorer_setting_is_rejected() -> None:
    with pytest.raises(ValidationError):
        Settings(scorer="gpt")  # type: ignore[arg-type]


# Postgres


async def add_tr_article(
    pool: AsyncConnectionPool[Any],
    fetched_at: datetime,
    title: str = TR_TITLE,
    published_at: datetime | None = None,
    *,
    source_id: str | None = None,
) -> str:
    """A Turkish article, of a new custom source unless `source_id` is given."""
    article_id = str(uuid.uuid4())
    async with pool.connection() as conn:
        for axis in AXIS_IDS:
            await conn.execute(
                "INSERT INTO bias_axes (id, name, description, negative_pole, positive_pole)"
                " VALUES (%s, '{}', '{}', '{}', '{}') ON CONFLICT DO NOTHING",
                (axis,),
            )
        if source_id is None:
            source_id = str(uuid.uuid4())
            ratings = [{"rater": "AllSides", "label": "Lean Left", "axis": "economic", "url": "x"}]
            await conn.execute(
                "INSERT INTO sources (id, name, url, country, language, kind, prior_ratings)"
                " VALUES (%s, 'Haber', %s, 'TR', 'tr', 'newspaper', %s)",
                (source_id, f"https://{source_id}.example.com.tr/", Jsonb(ratings)),
            )
        await conn.execute(
            "INSERT INTO articles (id, source_id, url, title, text, language, country,"
            " published_at, fetched_at, content_hash) VALUES (%s, %s, %s, %s, %s, 'tr', 'TR',"
            " %s, %s, %s)",
            (article_id, source_id, f"https://{article_id}.example.com.tr/", title, TR_TEXT,
             published_at or fetched_at, fetched_at, article_id),
        )  # fmt: skip
    return article_id


def reply_with(*answers: Sequence[str]) -> FakeClient:
    """An LLM naming the given categories, one answer per call."""
    replies = iter(answers)

    def reply(_: dict[str, Any]) -> str:
        return json.dumps({"score": 0, "confidence": 0.5, "evidence": [], "rationale": "",
                           "categories": next(replies)})  # fmt: skip

    return FakeClient(reply)


@pytest.mark.parametrize(
    ("answers", "stored"),
    [
        ((["economy", "politics"], ["economy"], ["economy", "politics"]), ["economy", "politics"]),
        ((["economy"], ["economy", "gardening"], ["health"]), ["economy"]),
        ((["economy"], [], []), None),
    ],
)
async def test_categories_most_llm_answers_agree_on_are_stored(
    answers: tuple[list[str], ...], stored: list[str] | None
) -> None:
    store = MemoryScoreStore([tr_article()])
    registry = ScorerRegistry()
    registry.enable(fake_scorer(reply_with(*answers)))
    result = await score_pending(store, SourcePriorScorer(), registry, now=NOW, limit=10)
    assert result.scored == 3
    assert store.categories.get("tr-1") == stored


async def test_postgres_llm_categories_rank_below_the_section(
    pg_pool: AsyncConnectionPool[Any],
) -> None:
    store = PostgresScoreStore(pg_pool)
    before = {"none": None, "event": "topic-event@1.0.0", "model": "topic-classifier@1.0.0+x",
              "section": "topic-section@1.0.0", "hand": "manual"}  # fmt: skip
    ids = {key: await add_tr_article(pg_pool, NOW) for key in before}
    async with pg_pool.connection() as conn:
        for topic in ("health", "economy"):
            await conn.execute(
                'INSERT INTO topics (id, name) VALUES (%s, \'{"en": "x"}\') ON CONFLICT DO NOTHING',
                (topic,),
            )
        for key, assigner in before.items():
            if assigner:
                await conn.execute(
                    "INSERT INTO article_topics (article_id, topic_id, assigned_by)"
                    " VALUES (%s, 'health', %s)",
                    (ids[key], assigner),
                )
    for id_ in ids.values():
        await store.save_categories(id_, ["economy"])
    async with pg_pool.connection() as conn:
        cur = await conn.execute(
            "SELECT article_id::text, topic_id, assigned_by FROM article_topics"
        )
        rows = {r[0]: r[1:] for r in await cur.fetchall()}
    llm = ("economy", "topic-llm@1.0.0")
    assert {key: rows[id_] for key, id_ in ids.items()} == {
        "none": llm,
        "event": llm,
        "model": llm,
        "section": ("health", "topic-section@1.0.0"),
        "hand": ("health", "manual"),
    }


async def test_postgres_store_never_overwrites(pg_pool: AsyncConnectionPool[Any]) -> None:
    store = PostgresScoreStore(pg_pool)
    article_id = await add_tr_article(pg_pool, NOW - timedelta(hours=1))
    await add_tr_article(pg_pool, NOW - timedelta(days=5))  # too old to score
    prior = SourcePriorScorer()

    result = await score_pending(store, prior, llm_registry(), now=NOW, limit=10)
    assert (result.articles, result.scored) == (1, 3)
    pending = await store.pending_scores(
        blend_versions(prior, llm_registry()),
        fetched_after=NOW - timedelta(days=2),
        now=NOW,
        max_attempts=4,
        limit=10,
    )
    assert pending == []

    rescored = ScoreResult("economic", 0.9, 0.9, (), prior.version, calibrated=False)
    assert await store.save_scores(article_id, [rescored]) == 0
    async with pg_pool.connection() as conn:
        cur = await conn.execute(
            "SELECT scorer_version, value, confidence, evidence, calibrated, basis"
            " FROM article_scores WHERE article_id = %s AND axis_id = 'economic'"
            " ORDER BY scorer_version",
            (article_id,),
        )
        rows = await cur.fetchall()
    assert len(rows) == 3
    by_version = {r[0]: r[1:] for r in rows}
    assert by_version[prior.version][:2] == (pytest.approx(-0.35), pytest.approx(0.6))
    blended = by_version[blend_versions(prior, llm_registry())["economic"]]
    assert blended[2] == [{"start": 0, "end": len(FIRST_SENTENCE), "quote": FIRST_SENTENCE}]
    assert not any(r[4] for r in rows)
    # Only the blend says what it rests on (#694).
    assert blended[4] == "llm" and by_version[prior.version][4] is None


async def test_postgres_pending_is_newest_first(pg_pool: AsyncConnectionPool[Any]) -> None:
    store = PostgresScoreStore(pg_pool)
    for i in range(3):
        await add_tr_article(pg_pool, NOW - timedelta(hours=10 - i), BROKEN_TITLE)
    fresh = await add_tr_article(pg_pool, NOW - timedelta(minutes=5))
    registry = llm_registry(FakeClient(fail_broken_reply))
    prior = SourcePriorScorer()
    for _ in range(2):
        await score_pending(store, prior, registry, now=NOW, limit=2)
    pending = await store.pending_scores(
        blend_versions(prior, registry),
        fetched_after=NOW - timedelta(days=2),
        now=NOW + SCORE_RETRY_DELAY,
        max_attempts=4,
        limit=10,
    )
    assert fresh not in {a.id for a in pending}
    assert len(pending) == 3


async def test_postgres_curated_only_leaves_custom_sources_out(
    pg_pool: AsyncConnectionPool[Any],
) -> None:
    # #315: while custom sources are paused, only curated articles are picked.
    store = PostgresScoreStore(pg_pool)
    own = await add_tr_article(pg_pool, NOW - timedelta(minutes=5), "Kendi kaynağımdan haber")
    curated = await add_tr_article(pg_pool, NOW - timedelta(minutes=10))
    async with pg_pool.connection() as conn:
        await conn.execute(
            "UPDATE sources SET is_curated = true"
            " WHERE id = (SELECT source_id FROM articles WHERE id = %s)",
            (curated,),
        )
    versions = blend_versions(SourcePriorScorer(), llm_registry())
    after = NOW - timedelta(days=2)
    every = await store.pending_scores(
        versions, fetched_after=after, now=NOW, max_attempts=4, limit=10
    )
    assert {(a.id, a.curated) for a in every} >= {(own, False), (curated, True)}
    only = await store.pending_scores(
        versions, fetched_after=after, now=NOW, max_attempts=4, limit=10, curated_only=True
    )
    assert curated in {a.id for a in only}
    assert all(a.curated for a in only)


async def test_postgres_never_offers_unscored_topic_articles(
    pg_pool: AsyncConnectionPool[Any],
) -> None:
    # #846: a stored sports story never reaches the scorers, so it uses no LLM budget.
    store = PostgresScoreStore(pg_pool)
    sports = await add_tr_article(pg_pool, NOW - timedelta(minutes=5), "Derbide kazanan çıkmadı")
    politics = await add_tr_article(pg_pool, NOW - timedelta(minutes=10))
    async with pg_pool.connection() as conn:
        await conn.execute("UPDATE articles SET unscored_topic = 'sports' WHERE id = %s", (sports,))
    client = FakeClient()
    result = await score_pending(
        store, SourcePriorScorer(), llm_registry(client), now=NOW, limit=10
    )
    assert result.articles == 1
    async with pg_pool.connection() as conn:
        cur = await conn.execute(
            "SELECT DISTINCT article_id::text FROM article_scores WHERE article_id IN (%s, %s)",
            (sports, politics),
        )
        assert await cur.fetchall() == [(politics,)]
    assert len(client.messages.calls) == len(AXIS_IDS)
    assert not any("Derbide" in str(call) for call in client.messages.calls)


async def test_score_job_skips_stories_categorised_as_sports(
    pg_pool: AsyncConnectionPool[Any],
) -> None:
    """The extract step knows only `spor` and `sport(s)`; the category covers the rest."""
    now = datetime.now(UTC)
    paths = ("deportes/derbi", "calcio/derby", "economia/pib")
    ids = {path: await add_tr_article(pg_pool, now) for path in paths}
    async with pg_pool.connection() as conn:
        for topic in ("sports", "economy"):
            await conn.execute(
                'INSERT INTO topics (id, name) VALUES (%s, \'{"en": "x"}\') ON CONFLICT DO NOTHING',
                (topic,),
            )
        for path, id_ in ids.items():
            await conn.execute(
                "UPDATE articles SET url = %s WHERE id = %s", (f"https://example.es/{path}", id_)
            )
    matcher = SectionMatcher.build(load_topics(categories_file()))

    result = await score_articles(
        {"pool": pg_pool, "scorers": llm_registry(), "categories": matcher}
    )

    assert (result["articles"], result["scored"]) == (1, 3)
    async with pg_pool.connection() as conn:
        cur = await conn.execute("SELECT id::text, unscored_topic FROM articles")
        assert dict(await cur.fetchall()) == {
            ids["deportes/derbi"]: "sports",
            ids["calcio/derby"]: "sports",
            ids["economia/pib"]: None,
        }


async def test_postgres_pending_is_newest_published_first(
    pg_pool: AsyncConnectionPool[Any],
) -> None:
    # The LLM budget goes to the latest stories (#606): a story published long ago but
    # fetched just now waits behind one published recently but fetched earlier.
    store = PostgresScoreStore(pg_pool)
    late_fetch = await add_tr_article(
        pg_pool, NOW - timedelta(minutes=5), "Eski bütçe haberi", NOW - timedelta(hours=30)
    )
    recent = await add_tr_article(
        pg_pool, NOW - timedelta(hours=2), TR_TITLE, NOW - timedelta(hours=3)
    )
    middle = await add_tr_article(
        pg_pool, NOW - timedelta(hours=1), TR_TITLE, NOW - timedelta(hours=10)
    )
    pending = await store.pending_scores(
        blend_versions(SourcePriorScorer(), llm_registry()),
        fetched_after=NOW - timedelta(days=2),
        now=NOW,
        max_attempts=4,
        limit=10,
    )
    assert [a.id for a in pending] == [recent, middle, late_fetch]
    assert all(a.language == "tr" for a in pending)


async def test_postgres_caps_and_backs_off_failing_articles(
    pg_pool: AsyncConnectionPool[Any],
) -> None:
    store = PostgresScoreStore(pg_pool)
    broken = await add_tr_article(pg_pool, NOW - timedelta(hours=1), BROKEN_TITLE)
    client = FakeClient(fail_broken_reply)
    registry = llm_registry(client)
    prior = SourcePriorScorer()
    now, max_attempts = NOW, 3
    for _ in range(24):  # every 5 minutes for two hours
        await score_pending(store, prior, registry, now=now, limit=10, max_attempts=max_attempts)
        now += timedelta(minutes=5)
    assert len(client.messages.calls) == max_attempts * len(AXIS_IDS)

    versions = blend_versions(prior, registry)
    async with pg_pool.connection() as conn:
        cur = await conn.execute(
            "SELECT axis_id, scorer_version, attempts, next_attempt_at - last_attempt_at"
            " FROM article_score_attempts WHERE article_id = %s ORDER BY axis_id",
            (broken,),
        )
        rows = await cur.fetchall()
    assert rows == [
        (axis, versions[axis], max_attempts, SCORE_RETRY_DELAY * 2 ** (max_attempts - 1))
        for axis in sorted(AXIS_IDS)
    ]

    # A healthy article is still scored.
    await add_tr_article(pg_pool, now - timedelta(minutes=1))
    result = await score_pending(store, prior, registry, now=now, limit=10, max_attempts=3)
    assert (result.articles, result.scored, result.failed) == (1, len(AXIS_IDS), 0)
    # Even much later, the capped article is not pending again.
    pending = await store.pending_scores(
        versions,
        fetched_after=NOW - timedelta(days=2),
        now=now + timedelta(days=1),
        max_attempts=max_attempts,
        limit=10,
    )
    assert pending == []


# Custom sources: scored once for every reader, capped per source and day (#314)


def custom_article(id_: str, source_id: str, title: str = TR_TITLE) -> PendingArticle:
    return replace(tr_article(id_, title), curated=False, source_id=source_id)


async def test_custom_sources_are_capped_per_utc_day() -> None:
    # Turkish articles of two custom sources and a curated one, oldest first; cap 2 a day.
    own = [custom_article(f"own-{i}", "own", f"Yerel meclis haberi {i}") for i in range(3)]
    other = [custom_article(f"other-{i}", "other") for i in range(2)]
    curated = [replace(tr_article(f"cur-{i}"), source_id="cur") for i in range(3)]
    store = MemoryScoreStore([*own, *other, *curated])
    registry = ScorerRegistry()
    registry.enable(DummyScorer())
    prior = SourcePriorScorer()

    first = await score_pending(store, prior, registry, now=NOW, limit=50, custom_cap=2)
    # Curated sources are not capped; each custom source gets its 2 newest articles.
    assert first.articles == 7
    taken = ("own-2", "own-1", "other-1", "other-0")
    assert store.score_day == dict.fromkeys(taken, NOW.date())

    later = await score_pending(
        store, prior, registry, now=NOW + timedelta(hours=1), limit=50, custom_cap=2
    )
    assert later.articles == 0  # own-0 waits, unscored, for the next UTC day

    tomorrow = NOW + timedelta(hours=4)  # 01:00 UTC on the next day
    next_day = await score_pending(store, prior, registry, now=tomorrow, limit=50, custom_cap=2)
    assert next_day.articles == 1
    assert store.score_day["own-0"] == tomorrow.date()
    versions = blend_versions(prior, registry)
    assert all(("own-0", axis, versions[axis]) in store.rows for axis in AXIS_IDS)


async def test_without_a_cap_custom_sources_are_not_limited() -> None:
    store = MemoryScoreStore([custom_article(f"own-{i}", "own") for i in range(3)])
    result = await score_pending(store, SourcePriorScorer(), ScorerRegistry(), now=NOW, limit=10)
    assert result.articles == 3
    assert store.score_day == {}


async def test_llm_cost_is_recorded_per_custom_source_and_day() -> None:
    ledger = MemorySpendLedger()
    registry = ScorerRegistry()
    registry.enable(fake_scorer(budget=DailyBudget(ledger, None, now=lambda: NOW)))
    store = MemoryScoreStore([custom_article("own-1", "own"), tr_article("cur-1")])

    result = await score_pending(
        store, SourcePriorScorer(), registry, now=NOW, limit=10, custom_cap=30
    )

    assert result.scored == 2 * len(AXIS_IDS)
    # The fake LLM bills 1000 input and 200 output tokens a call: 0.006 USD.
    calls, tokens_in, tokens_out, usd = ledger.source_usage[(NOW.date(), "own")]
    assert (calls, tokens_in, tokens_out) == (3, 3000, 600)
    assert usd == pytest.approx(0.018)
    assert list(ledger.source_usage) == [(NOW.date(), "own")]  # curated is not charged
    assert ledger.days[NOW.date()] == pytest.approx(0.036)


async def add_reader(pool: AsyncConnectionPool[Any], source_id: str) -> None:
    user_id = uuid.uuid4().hex
    async with pool.connection() as conn:
        await conn.execute(
            'INSERT INTO "user" (id, name, email) VALUES (%s, %s, %s)',
            (user_id, "Okur", f"{user_id}@example.com"),
        )
        await conn.execute(
            "INSERT INTO user_sources (user_id, source_id) VALUES (%s, %s)", (user_id, source_id)
        )


async def source_of(pool: AsyncConnectionPool[Any], article_id: str) -> str:
    async with pool.connection() as conn:
        cur = await conn.execute(
            "SELECT source_id::text FROM articles WHERE id = %s", (article_id,)
        )
        row = await cur.fetchone()
    assert row is not None
    return str(row[0])


async def scored_articles(pool: AsyncConnectionPool[Any]) -> set[str]:
    async with pool.connection() as conn:
        cur = await conn.execute("SELECT DISTINCT article_id::text FROM article_scores")
        return {r[0] for r in await cur.fetchall()}


async def test_postgres_custom_source_followed_by_two_readers_is_scored_once(
    pg_pool: AsyncConnectionPool[Any],
) -> None:
    store = PostgresScoreStore(pg_pool)
    article_id = await add_tr_article(pg_pool, NOW - timedelta(hours=1))
    source_id = await source_of(pg_pool, article_id)
    await add_reader(pg_pool, source_id)
    await add_reader(pg_pool, source_id)
    client = FakeClient()
    budget = DailyBudget(PostgresSpendLedger(pg_pool), None, now=lambda: NOW)
    registry = ScorerRegistry()
    registry.enable(fake_scorer(client, budget=budget))
    prior = SourcePriorScorer()

    for _ in range(2):
        await score_pending(store, prior, registry, now=NOW, limit=10, custom_cap=30)

    # One LLM call and one blended score per axis, whatever the number of readers.
    assert len(client.messages.calls) == len(AXIS_IDS)
    versions = blend_versions(prior, registry)
    async with pg_pool.connection() as conn:
        cur = await conn.execute(
            "SELECT axis_id, count(*) FROM article_scores"
            " WHERE article_id = %s AND scorer_version = ANY(%s) GROUP BY axis_id",
            (article_id, list(versions.values())),
        )
        assert dict(await cur.fetchall()) == dict.fromkeys(AXIS_IDS, 1)
        cur = await conn.execute(
            "SELECT day, source_id::text, calls, input_tokens, output_tokens, usd"
            " FROM custom_source_usage"
        )
        rows = await cur.fetchall()
    assert len(rows) == 1
    day, source, calls, tokens_in, tokens_out, usd = rows[0]
    assert (day, source, calls, tokens_in, tokens_out) == (NOW.date(), source_id, 3, 3000, 600)
    assert float(usd) == pytest.approx(0.018)


async def test_postgres_caps_custom_source_articles_per_day(
    pg_pool: AsyncConnectionPool[Any],
) -> None:
    store = PostgresScoreStore(pg_pool)
    oldest = await add_tr_article(pg_pool, NOW - timedelta(hours=3), "Belediye bütçesi")
    source_id = await source_of(pg_pool, oldest)
    newer = [
        await add_tr_article(pg_pool, NOW - timedelta(hours=h), f"Haber {h}", source_id=source_id)
        for h in (2, 1)
    ]
    curated = [await add_tr_article(pg_pool, NOW - timedelta(minutes=m)) for m in (10, 20, 30)]
    async with pg_pool.connection() as conn:
        await conn.execute(
            "UPDATE sources SET is_curated = true"
            " WHERE id IN (SELECT source_id FROM articles WHERE id = ANY(%s::uuid[]))",
            (curated,),
        )
    registry = ScorerRegistry()
    registry.enable(DummyScorer())
    prior = SourcePriorScorer()

    async def run(now: datetime) -> set[str]:
        before = await scored_articles(pg_pool)
        await score_pending(store, prior, registry, now=now, limit=50, custom_cap=2)
        return await scored_articles(pg_pool) - before

    # Curated sources are not capped; the custom source gets its 2 newest articles.
    assert await run(NOW) == {*newer, *curated}
    assert await run(NOW + timedelta(hours=1)) == set()
    # The next UTC day, still within the scoring window.
    tomorrow = NOW + timedelta(hours=4)
    assert await run(tomorrow) == {oldest}
    async with pg_pool.connection() as conn:
        cur = await conn.execute(
            "SELECT id::text, score_day FROM articles WHERE source_id = %s", (source_id,)
        )
        days = dict(await cur.fetchall())
    assert days == {newer[0]: NOW.date(), newer[1]: NOW.date(), oldest: tomorrow.date()}
