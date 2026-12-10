"""Source-prior scorer: a cheap, stable per-outlet prior on each axis.

The prior comes from the outlet, not the article text, so it takes a `SourceContext`
instead of text. It still returns a contract-valid `ScoreResult` (no evidence) so the
scoring step can blend it with the text scorers (#32). In order:

1. Third-party ratings in `sources.prior_ratings` (MBFC, AllSides) that name this axis
   and use a label we know: their mean.
2. Otherwise the median of the outlet's calibrated scores from the last 90 days, once
   there are at least `MIN_HISTORY` of them.
3. Otherwise a neutral prior: score 0, confidence 0.

Ratings are optional (decision in #132): a source without any gets path 2 or 3, never an
error. Opinion pieces get a down-weighted prior; wire copy gets none (confidence 0),
because an agency story says nothing about the outlet that republished it.
"""

import statistics
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Literal

from worker.scoring import AXIS_IDS, AxisId, ScoreResult

ArticleKind = Literal["news", "opinion", "wire"]

#: How far back the in-house fallback looks.
HISTORY_WINDOW = timedelta(days=90)
#: Fewest calibrated scores the fallback needs; fewer gives a neutral prior.
MIN_HISTORY = 10
RATING_CONFIDENCE = 0.6
HISTORY_CONFIDENCE = 0.4
#: Multiplier on confidence for opinion pieces.
OPINION_WEIGHT = 0.5

#: Known rater labels (lower case) mapped to a position on the axis the rating names.
#: The values are hand-picked, not fitted. Changing any of them changes the prior's
#: output, so it requires a `SourcePriorScorer.version` (`scorer_version`) bump.
#: "least biased" / "center" map to 0.0 but keep `RATING_CONFIDENCE`: a rated centrist
#: outlet is a confident 0, unlike the neutral prior (score 0, confidence 0).
LABEL_SCORES: Mapping[str, Mapping[str, float]] = {
    "media bias/fact check": {
        "extreme left": -1.0,
        "left": -0.7,
        "left-center": -0.35,
        "least biased": 0.0,
        "right-center": 0.35,
        "right": 0.7,
        "extreme right": 1.0,
    },
    "allsides": {
        "left": -0.7,
        "lean left": -0.35,
        "center": 0.0,
        "lean right": 0.35,
        "right": 0.7,
    },
}


@dataclass(frozen=True)
class PriorRating:
    """One `sources.prior_ratings` entry; `axis` is None when the rating names no axis."""

    rater: str
    label: str
    axis: AxisId | None = None


@dataclass(frozen=True)
class CalibratedScore:
    """One calibrated score of one of the outlet's articles."""

    axis: AxisId
    score: float
    published_at: datetime


@dataclass(frozen=True)
class SourceContext:
    """What the prior knows about an outlet."""

    #: ISO 3166-1 alpha-2 and BCP 47 tag of the source.
    country: str
    language: str
    #: Source kind from the curated list (newspaper, news_agency, …), or None.
    kind: str | None = None
    prior_ratings: Sequence[PriorRating] = ()
    #: Calibrated scores of the outlet's articles; the scorer applies the 90-day window.
    recent_scores: Sequence[CalibratedScore] = field(default_factory=tuple)


def rating_score(rating: PriorRating) -> float | None:
    """Axis position for a known rater label, else None."""
    labels = LABEL_SCORES.get(rating.rater.strip().lower())
    if labels is None:
        return None
    return labels.get(rating.label.strip().lower())


def _require_aware(value: datetime, name: str) -> None:
    if value.tzinfo is None or value.utcoffset() is None:
        raise ValueError(f"{name} must be timezone-aware (UTC), got naive {value.isoformat()}")


class SourcePriorScorer:
    version = "source-prior@1.0.0"
    axes: frozenset[AxisId] = frozenset(AXIS_IDS)

    def prior(
        self,
        source: SourceContext,
        *,
        axis: AxisId,
        article_kind: ArticleKind,
        now: datetime,
    ) -> ScoreResult:
        """Prior for an article of `article_kind` from `source` on `axis`, as of `now`.

        `now` and every `CalibratedScore.published_at` must be timezone-aware (UTC);
        a naive datetime raises `ValueError` rather than a naive/aware `TypeError`.
        """
        if axis not in self.axes:
            raise ValueError(f"{self.version} does not score {axis!r}")
        _require_aware(now, "now")
        for recent in source.recent_scores:
            _require_aware(recent.published_at, "CalibratedScore.published_at")
        if article_kind == "wire" or source.kind == "news_agency":
            return self._result(axis, 0.0, 0.0)

        rated = [
            s for r in source.prior_ratings if r.axis == axis and (s := rating_score(r)) is not None
        ]
        if rated:
            score, confidence = statistics.fmean(rated), RATING_CONFIDENCE
        else:
            since = now - HISTORY_WINDOW
            history = [
                s.score
                for s in source.recent_scores
                if s.axis == axis and since <= s.published_at <= now
            ]
            if len(history) < MIN_HISTORY:
                return self._result(axis, 0.0, 0.0)
            score, confidence = statistics.median(history), HISTORY_CONFIDENCE

        if article_kind == "opinion":
            confidence *= OPINION_WEIGHT
        return self._result(axis, score, confidence)

    def _result(self, axis: AxisId, score: float, confidence: float) -> ScoreResult:
        return ScoreResult(axis, score, confidence, (), self.version, calibrated=False)
