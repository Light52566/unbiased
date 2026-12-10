"""Scorer contract suite, `check_score` and the scorer registry.

Every scorer in SCORERS must pass the contract tests; add new scorers there.
Fixtures cover English, Turkish and German text.
"""

import dataclasses
from typing import Any

import pytest
from fake_llm import fake_scorer

from worker.scoring import (
    AXIS_IDS,
    AxisId,
    DummyScorer,
    EvidenceSpan,
    ScoreContractError,
    Scorer,
    ScoreResult,
    ScorerRegistry,
    check_score,
)

SCORERS: list[Scorer] = [DummyScorer(), fake_scorer()]

#: (text, language, country)
FIXTURES = [
    (
        "The government will cut corporate taxes next year. Unions called the plan unfair.",
        "en",
        "US",
    ),
    (
        "Hükümet asgari ücrete yüzde 30 zam yaptı. Muhalefet artışın yetersiz olduğunu söyledi.",
        "tr",
        "TR",
    ),
    (
        "Die Regierung plant strengere Regeln für Mieten. Vermieter kritisieren den Entwurf.",
        "de",
        "DE",
    ),
]


@pytest.fixture(params=SCORERS, ids=lambda s: s.version)
def scorer(request: pytest.FixtureRequest) -> Scorer:
    result: Scorer = request.param
    return result


# --- contract suite -----------------------------------------------------------------


def test_declares_version_and_axes(scorer: Scorer) -> None:
    assert scorer.version.strip()
    assert scorer.axes
    assert scorer.axes <= set(AXIS_IDS)


@pytest.mark.parametrize(("text", "language", "country"), FIXTURES, ids=[f[1] for f in FIXTURES])
async def test_scores_every_supported_axis_within_contract(
    scorer: Scorer, text: str, language: str, country: str
) -> None:
    for axis in sorted(scorer.axes):
        result = await scorer.score(text, language=language, country=country, axis=axis)
        check_score(result, text=text, axis=axis, scorer_version=scorer.version)


async def test_is_deterministic_for_the_same_input(scorer: Scorer) -> None:
    text, language, country = FIXTURES[1]
    axis = sorted(scorer.axes)[0]
    first = await scorer.score(text, language=language, country=country, axis=axis)
    second = await scorer.score(text, language=language, country=country, axis=axis)
    assert first == second


async def test_rejects_unsupported_axis(scorer: Scorer) -> None:
    with pytest.raises(ValueError):
        await scorer.score("Text.", language="en", country="US", axis="not_an_axis")  # type: ignore[arg-type]


async def test_handles_empty_text(scorer: Scorer) -> None:
    axis = sorted(scorer.axes)[0]
    result = await scorer.score("", language="tr", country="TR", axis=axis)
    check_score(result, text="", axis=axis, scorer_version=scorer.version)


# --- DummyScorer specifics ------------------------------------------------------------


async def test_dummy_quotes_first_sentence_and_is_uncalibrated() -> None:
    text, language, country = FIXTURES[1]
    result = await DummyScorer().score(text, language=language, country=country, axis="economic")
    assert [s.quote for s in result.evidence] == ["Hükümet asgari ücrete yüzde 30 zam yaptı."]
    assert result.calibrated is False


# --- check_score ----------------------------------------------------------------------

TEXT = "Taxes rise. Critics object."
VALID = ScoreResult(
    axis="economic",
    score=0.2,
    confidence=0.7,
    evidence=(EvidenceSpan(0, 11, "Taxes rise."),),
    scorer_version="test@1",
    calibrated=False,
)


def test_check_score_accepts_valid_result() -> None:
    check_score(VALID, text=TEXT, axis="economic", scorer_version="test@1")


def test_check_score_accepts_int_score_and_confidence() -> None:
    # ScoreSchema uses z.number(), which accepts integers such as -1, 0 and 1.
    ints = dataclasses.replace(VALID, score=-1, confidence=1)
    check_score(ints, text=TEXT, axis="economic", scorer_version="test@1")


@pytest.mark.parametrize(
    "changes",
    [
        {"axis": "social"},
        {"scorer_version": "test@2"},
        {"score": 1.01},
        {"score": -1.01},
        {"score": float("nan")},
        {"confidence": -0.1},
        {"confidence": 1.1},
        {"score": True},
        {"confidence": False},
        {"score": "0.2"},
        {"calibrated": 1},
        {"evidence": (EvidenceSpan(0, 99, "Taxes rise."),)},
        {"evidence": (EvidenceSpan(5, 5, ""),)},
        {"evidence": (EvidenceSpan(0, 11, "Taxes fall."),)},
    ],
    ids=lambda c: next(iter(c)),
)
def test_check_score_rejects_broken_result(changes: dict[str, Any]) -> None:
    broken = dataclasses.replace(VALID, **changes)
    with pytest.raises(ScoreContractError):
        check_score(broken, text=TEXT, axis="economic", scorer_version="test@1")


# --- registry -------------------------------------------------------------------------


class EconomicOnly(DummyScorer):
    version = "economic-only@1"
    axes: frozenset[AxisId] = frozenset({"economic"})


def test_registry_enables_scorer_on_its_axes_by_default() -> None:
    registry = ScorerRegistry()
    dummy, economic = DummyScorer(), EconomicOnly()
    registry.enable(dummy)
    registry.enable(economic)
    assert registry.enabled("economic") == [dummy, economic]
    assert registry.enabled("social") == [dummy]
    assert registry.enabled("government_alignment") == [dummy]


def test_registry_enables_scorer_on_chosen_axes() -> None:
    registry = ScorerRegistry()
    dummy = DummyScorer()
    registry.enable(dummy, axes=["government_alignment"])
    assert registry.enabled("government_alignment") == [dummy]
    assert registry.enabled("economic") == []


def test_registry_dedupes_axes_in_one_enable_call() -> None:
    registry = ScorerRegistry()
    dummy = DummyScorer()
    registry.enable(dummy, axes=["social", "social"])
    assert registry.enabled("social") == [dummy]


def test_registry_rejects_unsupported_axis_without_partial_enable() -> None:
    registry = ScorerRegistry()
    with pytest.raises(ValueError, match="does not score"):
        registry.enable(EconomicOnly(), axes=["economic", "social"])
    assert registry.enabled("economic") == []


def test_registry_rejects_same_version_twice_on_an_axis() -> None:
    registry = ScorerRegistry()
    registry.enable(DummyScorer())
    with pytest.raises(ValueError, match="already enabled"):
        registry.enable(DummyScorer(), axes=["social"])
