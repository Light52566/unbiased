"""Disagreement between the two LLM families lowers confidence and widens the band (#30)."""

import json
from collections.abc import Iterator
from typing import Any

import pytest
from fake_llm import fake_scorer, registry_of
from fastapi.testclient import TestClient
from test_gemini_scorer import FakeGemini, article_in, gemini_reply, gemini_scorer
from test_score_step import NOW, MemoryScoreStore, tr_article

from worker.api import app, get_flagger, get_scorers
from worker.blend import (
    DISAGREEMENT_THRESHOLD,
    blend,
    disagreement,
    uncertainty_band,
    widen,
)
from worker.flags import DummyFlagger
from worker.prior import SourcePriorScorer
from worker.score_step import blend_versions, score_pending

#: Made-up Turkish snippet; the fake Claude scores it -0.4 at confidence 0.7.
TURKISH = (
    "Hükümet asgari ücrete yüzde 30 zam yaptı. Muhalefet artışın enflasyon karşısında "
    "yetersiz kaldığını söyledi."
)


@pytest.fixture(autouse=True)
def dummy_flagger() -> Iterator[None]:
    """Flags are tested in test_flags.py; never let these tests reach a real LLM flagger."""
    app.dependency_overrides[get_flagger] = DummyFlagger
    yield
    app.dependency_overrides.clear()


def gemini_at(score: float) -> FakeGemini:
    """A fake Gemini answering `score` at confidence 0.6, quoting the first sentence."""

    def reply(request: dict[str, Any]) -> dict[str, Any]:
        first = article_in(request).split(". ", 1)[0] + "."
        answer = {"score": score, "confidence": 0.6, "evidence": [first], "rationale": "Test."}
        return gemini_reply(json.dumps(answer))

    return FakeGemini(reply)


def width(band: tuple[float, float]) -> float:
    return band[1] - band[0]


def test_disagreement_is_the_spread_of_two_or_more_judges() -> None:
    assert disagreement([]) is None
    assert disagreement([0.4]) is None
    assert disagreement([-0.4, 0.3]) == pytest.approx(0.7)
    assert disagreement([0.1, -0.5, 0.2]) == pytest.approx(0.7)


def test_disagreement_above_the_threshold_widens_the_band() -> None:
    c = blend([(-0.4, 0.7), (0.3, 0.6)]).confidence
    # At or below the threshold, or with one judge, nothing changes.
    assert widen(c, None) == c
    assert widen(c, DISAGREEMENT_THRESHOLD) == c
    # Above it confidence drops and the band widens, more so the further apart they are.
    assert widen(c, 0.7) < c
    assert widen(c, 1.5) < widen(c, 0.7)
    assert width(uncertainty_band(0.0, widen(c, 0.7))) > width(uncertainty_band(0.0, c))
    # Variance (1 - c) / c grows by exactly (d / 2)^2.
    assert (1 - widen(c, 0.7)) / widen(c, 0.7) == pytest.approx((1 - c) / c + 0.35**2)
    # Nothing to lower at zero confidence.
    assert widen(0.0, 2.0) == 0.0


@pytest.mark.parametrize(("gemini", "spread", "widened"), [(0.3, 0.7, True), (-0.2, 0.2, False)])
async def test_score_step_stores_disagreement_of_the_llm_judges(
    gemini: float, spread: float, widened: bool
) -> None:
    registry = registry_of(fake_scorer(), gemini_scorer(gemini_at(gemini)))
    store = MemoryScoreStore([tr_article()])
    prior = SourcePriorScorer()
    await score_pending(store, prior, registry, now=NOW, limit=10)

    versions = blend_versions(prior, registry)
    rows = store.rows
    blended = rows[("tr-1", "economic", versions["economic"])]
    # The source prior (-0.35) is not an LLM judge: only Claude and Gemini count.
    assert blended.disagreement == pytest.approx(spread)
    plain = blend([(-0.35, 0.6), (-0.4, 0.7), (gemini, 0.6)])
    assert blended.score == pytest.approx(plain.score)
    assert (blended.confidence < plain.confidence) is widened
    # Components carry no disagreement of their own.
    others = [r for (_, _, v), r in rows.items() if not v.startswith("blend@")]
    assert all(r.disagreement is None for r in others)


def test_snippet_returns_disagreement_and_a_wider_band() -> None:
    def post(gemini: float) -> dict[str, Any]:
        registry = registry_of(fake_scorer(), gemini_scorer(gemini_at(gemini)))
        app.dependency_overrides[get_scorers] = lambda: registry
        try:
            response = TestClient(app).post("/score", json={"text": TURKISH, "country": "TR"})
        finally:
            del app.dependency_overrides[get_scorers]
        assert response.status_code == 200
        score: dict[str, Any] = response.json()["scores"][0]
        return score

    close, apart = post(-0.3), post(0.3)
    assert close["disagreement"] == pytest.approx(0.1)
    assert apart["disagreement"] == pytest.approx(0.7)
    assert apart["confidence"] < close["confidence"]
    assert apart["high"] - apart["low"] > close["high"] - close["low"]


def test_one_scorer_has_no_disagreement() -> None:
    app.dependency_overrides[get_scorers] = lambda: registry_of(fake_scorer())
    try:
        response = TestClient(app).post("/score", json={"text": TURKISH, "country": "TR"})
    finally:
        del app.dependency_overrides[get_scorers]
    assert all(s["disagreement"] is None for s in response.json()["scores"])
