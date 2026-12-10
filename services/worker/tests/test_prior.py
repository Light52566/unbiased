"""Source-prior scorer: ratings, 90-day fallback, neutral prior, opinion and wire copy.

Fixtures cover a US English source and Turkish sources.
"""

from datetime import UTC, datetime, timedelta

import pytest

from worker.prior import (
    HISTORY_CONFIDENCE,
    MIN_HISTORY,
    OPINION_WEIGHT,
    RATING_CONFIDENCE,
    CalibratedScore,
    PriorRating,
    SourceContext,
    SourcePriorScorer,
)
from worker.scoring import AXIS_IDS, ScoreResult, check_score

NOW = datetime(2026, 12, 9, 12, tzinfo=UTC)
scorer = SourcePriorScorer()

RATED_US = SourceContext(
    country="US",
    language="en",
    kind="newspaper",
    prior_ratings=(
        PriorRating("Media Bias/Fact Check", "Left-Center", "economic"),
        PriorRating("AllSides", "Lean Left", "economic"),
        PriorRating("AllSides", "Left", "social"),
    ),
)


def history(*scores: float, axis: str = "economic", days_ago: int = 1) -> list[CalibratedScore]:
    when = NOW - timedelta(days=days_ago)
    return [CalibratedScore(axis, s, when) for s in scores]  # type: ignore[arg-type]


#: Turkish outlet with no prior_ratings but a month of calibrated scores.
UNRATED_TR = SourceContext(
    country="TR",
    language="tr",
    kind="newspaper",
    recent_scores=history(*([0.6] * 6 + [0.8] * 5), axis="government_alignment"),
)


def prior(source: SourceContext, axis: str = "economic", kind: str = "news") -> ScoreResult:
    result = scorer.prior(source, axis=axis, article_kind=kind, now=NOW)  # type: ignore[arg-type]
    check_score(result, text="", axis=axis, scorer_version=scorer.version)  # type: ignore[arg-type]
    assert result.evidence == ()
    assert result.calibrated is False
    return result


def test_rated_source_uses_mean_of_known_ratings_on_the_axis() -> None:
    result = prior(RATED_US, "economic")
    assert result.score == pytest.approx(-0.35)
    assert result.confidence == RATING_CONFIDENCE
    assert prior(RATED_US, "social").score == pytest.approx(-0.7)


def test_ratings_without_axis_or_with_unknown_labels_are_ignored() -> None:
    source = SourceContext(
        country="TR",
        language="tr",
        prior_ratings=(
            PriorRating("Media Bias/Fact Check", "Right"),  # names no axis
            PriorRating("Örnek Medya Gözlemevi", "Sağ", "economic"),  # unknown rater
            PriorRating("AllSides", "Mixed", "economic"),  # unknown label
        ),
    )
    result = prior(source, "economic")
    assert (result.score, result.confidence) == (0.0, 0.0)


def test_unrated_source_falls_back_to_90_day_median() -> None:
    result = prior(UNRATED_TR, "government_alignment")
    assert result.score == pytest.approx(0.6)
    assert result.confidence == HISTORY_CONFIDENCE


def test_ratings_win_over_history() -> None:
    source = SourceContext(
        country="TR",
        language="tr",
        prior_ratings=(PriorRating("AllSides", "Right", "economic"),),
        recent_scores=history(*([-0.9] * MIN_HISTORY)),
    )
    assert prior(source).score == pytest.approx(0.7)


def test_history_ignores_scores_outside_window_and_other_axes() -> None:
    source = SourceContext(
        country="TR",
        language="tr",
        recent_scores=[
            *history(*([0.5] * (MIN_HISTORY - 1))),
            *history(-1.0, -1.0, days_ago=91),
            *history(-1.0, axis="social"),
        ],
    )
    result = prior(source)
    assert (result.score, result.confidence) == (0.0, 0.0)
    source = SourceContext(
        country="TR",
        language="tr",
        recent_scores=[*source.recent_scores, *history(0.5, days_ago=90)],
    )
    assert prior(source).score == pytest.approx(0.5)


@pytest.mark.parametrize("axis", AXIS_IDS)
def test_source_without_ratings_or_history_gets_neutral_prior(axis: str) -> None:
    source = SourceContext(country="TR", language="tr", kind="newspaper")
    result = prior(source, axis)
    assert (result.score, result.confidence) == (0.0, 0.0)


@pytest.mark.parametrize("source", [RATED_US, UNRATED_TR], ids=["rated", "history"])
def test_opinion_prior_is_down_weighted(source: SourceContext) -> None:
    axis = "economic" if source is RATED_US else "government_alignment"
    news, opinion = prior(source, axis, "news"), prior(source, axis, "opinion")
    assert opinion.score == news.score
    assert opinion.confidence == pytest.approx(news.confidence * OPINION_WEIGHT)
    assert 0 < opinion.confidence < news.confidence


@pytest.mark.parametrize("source", [RATED_US, UNRATED_TR], ids=["rated", "history"])
def test_wire_copy_gets_no_prior(source: SourceContext) -> None:
    for axis in AXIS_IDS:
        result = prior(source, axis, "wire")
        assert (result.score, result.confidence) == (0.0, 0.0)


def test_news_agency_source_gets_no_prior() -> None:
    agency = SourceContext(
        country="TR",
        language="tr",
        kind="news_agency",
        prior_ratings=(PriorRating("AllSides", "Right", "government_alignment"),),
    )
    result = prior(agency, "government_alignment")
    assert (result.score, result.confidence) == (0.0, 0.0)


@pytest.mark.parametrize(
    ("rater", "label"), [("Media Bias/Fact Check", "Least Biased"), ("AllSides", "Center")]
)
def test_center_rating_is_a_confident_zero_unlike_neutral_prior(rater: str, label: str) -> None:
    source = SourceContext(
        country="TR", language="tr", prior_ratings=(PriorRating(rater, label, "economic"),)
    )
    result = prior(source)
    assert (result.score, result.confidence) == (0.0, RATING_CONFIDENCE)


def test_rejects_naive_now() -> None:
    with pytest.raises(ValueError, match="now must be timezone-aware"):
        scorer.prior(RATED_US, axis="economic", article_kind="news", now=NOW.replace(tzinfo=None))


def test_rejects_naive_published_at() -> None:
    naive = NOW.replace(tzinfo=None) - timedelta(days=1)
    source = SourceContext(
        country="TR",
        language="tr",
        recent_scores=[CalibratedScore("economic", 0.5, naive)] * MIN_HISTORY,
    )
    with pytest.raises(ValueError, match="published_at must be timezone-aware"):
        scorer.prior(source, axis="economic", article_kind="news", now=NOW)


def test_rejects_unsupported_axis() -> None:
    with pytest.raises(ValueError, match="does not score"):
        scorer.prior(RATED_US, axis="not_an_axis", article_kind="news", now=NOW)  # type: ignore[arg-type]
