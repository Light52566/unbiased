"""Score step: blending, versioning and storage, with a mocked LLM and Turkish text."""

import json
import math
import uuid
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from fake_llm import FakeClient, fake_scorer
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool
from pydantic import ValidationError

from worker.blend import blend, blend_version, uncertainty_band
from worker.config import Settings
from worker.jobs import build_scorers
from worker.prior import PriorRating, SourceContext, SourcePriorScorer
from worker.score_step import (
    PendingArticle,
    ScoreStore,
    blend_versions,
    score_pending,
)
from worker.scoring import AXIS_IDS, AxisId, DummyScorer, ScoreResult, ScorerRegistry
from worker.store import PostgresScoreStore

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

    async def pending_scores(
        self, blend_versions: Mapping[AxisId, str], *, fetched_after: datetime, limit: int
    ) -> list[PendingArticle]:
        pending = []
        for a in reversed(self.articles):
            missing = tuple(
                axis for axis, v in blend_versions.items() if (a.id, axis, v) not in self.rows
            )
            if missing:
                pending.append(PendingArticle(**{**a.__dict__, "axes": missing}))
        return pending[:limit]

    async def save_scores(self, article_id: str, results: Sequence[ScoreResult]) -> int:
        new = 0
        for r in results:
            key = (article_id, r.axis, r.scorer_version)
            if key not in self.rows:
                self.rows[key] = r
                new += 1
        return new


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
    pending = await store.pending_scores(
        blend_versions(SourcePriorScorer(), registry), fetched_after=NOW, limit=10
    )
    assert [a.axes for a in pending] == [("economic",)]


async def test_failing_articles_cannot_block_new_ones() -> None:
    # More permanently failing articles than one batch holds, then a fresh one.
    broken = [tr_article(f"broken-{i}", BROKEN_TITLE) for i in range(3)]
    store = MemoryScoreStore([*broken, tr_article("fresh")])
    registry = llm_registry(FakeClient(fail_broken_reply))
    for _ in range(2):
        await score_pending(store, SourcePriorScorer(), registry, now=NOW, limit=2)
    versions = blend_versions(SourcePriorScorer(), registry)
    assert all(("fresh", axis, versions[axis]) in store.rows for axis in AXIS_IDS)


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
    pool: AsyncConnectionPool[Any], fetched_at: datetime, title: str = TR_TITLE
) -> str:
    source_id, article_id = str(uuid.uuid4()), str(uuid.uuid4())
    async with pool.connection() as conn:
        for axis in AXIS_IDS:
            await conn.execute(
                "INSERT INTO bias_axes (id, name, description, negative_pole, positive_pole)"
                " VALUES (%s, '{}', '{}', '{}', '{}') ON CONFLICT DO NOTHING",
                (axis,),
            )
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
             fetched_at, fetched_at, article_id),
        )  # fmt: skip
    return article_id


async def test_postgres_store_never_overwrites(pg_pool: AsyncConnectionPool[Any]) -> None:
    store = PostgresScoreStore(pg_pool)
    article_id = await add_tr_article(pg_pool, NOW - timedelta(hours=1))
    await add_tr_article(pg_pool, NOW - timedelta(days=5))  # too old to score
    prior = SourcePriorScorer()

    result = await score_pending(store, prior, llm_registry(), now=NOW, limit=10)
    assert (result.articles, result.scored) == (1, 3)
    pending = await store.pending_scores(
        blend_versions(prior, llm_registry()), fetched_after=NOW - timedelta(days=2), limit=10
    )
    assert pending == []

    rescored = ScoreResult("economic", 0.9, 0.9, (), prior.version, calibrated=False)
    assert await store.save_scores(article_id, [rescored]) == 0
    async with pg_pool.connection() as conn:
        cur = await conn.execute(
            "SELECT scorer_version, value, confidence, evidence, calibrated FROM article_scores"
            " WHERE article_id = %s AND axis_id = 'economic' ORDER BY scorer_version",
            (article_id,),
        )
        rows = await cur.fetchall()
    assert len(rows) == 3
    by_version = {r[0]: r[1:] for r in rows}
    assert by_version[prior.version][:2] == (pytest.approx(-0.35), pytest.approx(0.6))
    blended = by_version[blend_versions(prior, llm_registry())["economic"]]
    assert blended[2] == [{"start": 0, "end": len(FIRST_SENTENCE), "quote": FIRST_SENTENCE}]
    assert not any(r[4] for r in rows)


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
        blend_versions(prior, registry), fetched_after=NOW - timedelta(days=2), limit=10
    )
    assert fresh not in {a.id for a in pending}
    assert len(pending) == 3
