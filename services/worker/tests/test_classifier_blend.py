"""Trained classifiers in the live score step (#694): settings, the LLM-first blend with
the classifier standing in, and the scorer's concurrency and model checks. Turkish text,
a tiny generated model."""

import asyncio
import logging
from datetime import timedelta
from pathlib import Path

import onnx
import pytest
from fake_llm import FakeClient, fake_scorer
from test_classifier_scorer import TR, write_model
from test_score_step import NOW, MemoryScoreStore, tr_article

from worker.blend import blend
from worker.budget import BudgetExhausted
from worker.classifier_scorer import ClassifierModelError, ClassifierScorer
from worker.config import Settings
from worker.jobs import build_scorers
from worker.prior import SourceContext, SourcePriorScorer
from worker.score_step import PendingArticle, blend_versions, score_pending
from worker.scoring import AXIS_IDS, AxisId, ScoreResult, ScorerRegistry, is_classifier


def registry_with(model: Path) -> tuple[ScorerRegistry, ClassifierScorer]:
    registry = ScorerRegistry()
    registry.enable(fake_scorer(FakeClient()))
    clf = ClassifierScorer(model)
    registry.enable(clf)
    return registry, clf


def test_setting_enables_each_model_folder_and_skips_a_broken_one(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    good = write_model(tmp_path / "clf-berturk")
    broken = tmp_path / "clf-missing"
    settings = Settings(anthropic_api_key=None, classifier_model_dirs=f" {good} ,{broken},")
    with caplog.at_level(logging.ERROR):
        registry = build_scorers(settings)
    assert "clf-missing" in caplog.text
    (clf,) = registry.enabled("government_alignment")
    assert is_classifier(clf.version)
    assert [s.version for s in registry.enabled("economic")] == [clf.version]
    assert registry.enabled("social") == []  # it did not beat the baseline there


def test_no_setting_means_no_classifier() -> None:
    registry = build_scorers(Settings(anthropic_api_key=None))
    assert all(registry.enabled(axis) == [] for axis in AXIS_IDS)


async def test_llm_score_is_used_when_the_llm_answers(tmp_path: Path) -> None:
    registry, clf = registry_with(write_model(tmp_path / "m"))
    store = MemoryScoreStore([tr_article()])
    result = await score_pending(store, SourcePriorScorer(), registry, now=NOW, limit=10)
    assert (result.scored, result.failed) == (3, 0)

    versions = blend_versions(SourcePriorScorer(), registry)
    # The classifier's score is stored next to the LLM's, for the app to show both.
    g = store.rows[("tr-1", "government_alignment", clf.version)]
    assert (g.score, g.confidence) == pytest.approx((0.2449, 0.6), abs=1e-3)
    blended = store.rows[("tr-1", "government_alignment", versions["government_alignment"])]
    prior = store.rows[("tr-1", "government_alignment", SourcePriorScorer.version)]
    expected = blend([(prior.score, prior.confidence), (-0.4, 0.7)])
    assert (blended.score, blended.confidence) == pytest.approx(
        (expected.score, expected.confidence)
    )
    assert blended.basis == "llm"
    assert blended.disagreement is None  # one LLM judge; the classifier is none
    assert store.rows[("tr-1", "social", versions["social"])].basis == "llm"


class OverBudget:
    """An LLM scorer whose daily budget is spent."""

    version = "llm-rubric@9.9.9"
    axes = frozenset(AXIS_IDS)

    async def score(self, text: str, *, language: str, country: str, axis: AxisId) -> ScoreResult:
        raise BudgetExhausted


async def test_classifier_stands_in_while_the_llm_budget_is_spent(tmp_path: Path) -> None:
    registry = ScorerRegistry()
    registry.enable(OverBudget())
    clf = ClassifierScorer(write_model(tmp_path / "m"))
    registry.enable(clf)
    store = MemoryScoreStore([tr_article()])
    result = await score_pending(store, SourcePriorScorer(), registry, now=NOW, limit=10)
    assert (result.scored, result.over_budget) == (0, 3)

    blends = [r for (_, _, v), r in store.rows.items() if v.startswith("blend@")]
    # Only the axes the classifier scores get a stand-in blend; social waits for the LLM.
    assert {r.axis for r in blends} == {"economic", "government_alignment"}
    g = next(r for r in blends if r.axis == "government_alignment")
    prior = store.rows[("tr-1", "government_alignment", SourcePriorScorer.version)]
    expected = blend([(prior.score, prior.confidence), (0.2449, 0.6)])
    assert g.score == pytest.approx(expected.score, abs=1e-3)
    assert g.basis == "classifier"
    # Still pending in full, so the LLM scores it once the budget opens again.
    versions = blend_versions(SourcePriorScorer(), registry)
    assert g.scorer_version != versions["government_alignment"]
    pending = await store.pending_scores(
        versions, fetched_after=NOW - timedelta(days=2), now=NOW, max_attempts=4, limit=10
    )
    assert [a.id for a in pending] == ["tr-1"]


async def test_language_the_model_was_not_trained_on_stores_no_classifier_row(
    tmp_path: Path,
) -> None:
    registry, clf = registry_with(write_model(tmp_path / "m"))
    source = SourceContext(country="DE", language="de", kind="newspaper", prior_ratings=())
    de = PendingArticle("de-1", "Die Zentralbank", None, "Die Zinsen.", "de", "DE", source,
                        AXIS_IDS)  # fmt: skip
    store = MemoryScoreStore([de])
    result = await score_pending(store, SourcePriorScorer(), registry, now=NOW, limit=10)
    assert (result.scored, result.failed) == (3, 0)
    assert not any(v == clf.version for _, _, v in store.rows)
    versions = blend_versions(SourcePriorScorer(), registry)
    blended = store.rows[("de-1", "government_alignment", versions["government_alignment"])]
    assert blended.score == pytest.approx(-0.4)
    assert blended.basis == "llm"


async def test_concurrent_axes_share_one_model_run(tmp_path: Path) -> None:
    scorer = ClassifierScorer(write_model(tmp_path / "m"))
    calls = 0
    predict = scorer._predict

    def counting(text: str) -> list[float]:
        nonlocal calls
        calls += 1
        return predict(text)

    scorer._predict = counting  # type: ignore[method-assign]
    results = await asyncio.gather(
        *(scorer.score(TR, language="tr", country="TR", axis=a) for a in sorted(scorer.axes) * 3)
    )
    assert calls == 1
    assert len({r.score for r in results}) == 2


async def test_a_failed_run_is_not_cached(tmp_path: Path) -> None:
    scorer = ClassifierScorer(write_model(tmp_path / "m"))
    predict = scorer._predict

    def broken(text: str) -> list[float]:
        raise RuntimeError("onnx failed")

    scorer._predict = broken  # type: ignore[method-assign]
    with pytest.raises(RuntimeError):
        await scorer.score(TR, language="tr", country="TR", axis="economic")
    scorer._predict = predict  # type: ignore[method-assign]
    r = await scorer.score(TR, language="tr", country="TR", axis="economic")
    assert r.score == pytest.approx(0.6351, abs=1e-3)


def test_unreadable_model_json_is_a_model_error(tmp_path: Path) -> None:
    d = write_model(tmp_path / "m")
    (d / "model.json").write_text("{not json")
    with pytest.raises(ClassifierModelError, match="model.json"):
        ClassifierScorer(d)
    (d / "model.json").write_text('{"name": "x", "axes": [], "languages": ["tr"], '
                                  '"max_length": 4, "test_metrics": 7}')  # fmt: skip
    with pytest.raises(ClassifierModelError, match="model.json"):
        ClassifierScorer(d)


def test_model_without_a_scores_output_is_rejected(tmp_path: Path) -> None:
    d = write_model(tmp_path / "m")
    model = onnx.load(str(d / "model.onnx"))
    model.graph.output[0].name = "logits"
    model.graph.node[-1].output[0] = "logits"
    onnx.save(model, str(d / "model.onnx"))
    with pytest.raises(ClassifierModelError, match="'scores' output"):
        ClassifierScorer(d)
