"""Scorer contract: what every bias scorer takes, returns and promises.

This fixes the interface, not the model. A scorer reads one article's text with its
language and country and places it on one axis. Every result carries a confidence, the
quoted evidence it rests on, the scorer version that produced it (scores are versioned
and never overwritten) and whether that scorer is calibrated for the article's
country/language. Shapes mirror `ScoreSchema` in packages/shared and the
`article_scores` table in packages/db.

`check_score` enforces the contract at runtime; `ScorerRegistry` holds the scorers
enabled for each axis.
"""

import hashlib
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Literal, Protocol, get_args

#: Bias axes; must match AXIS_IDS in packages/shared. Every axis runs from -1 to +1.
AxisId = Literal["economic", "social", "government_alignment"]
AXIS_IDS: tuple[AxisId, ...] = get_args(AxisId)
AXIS_MIN = -1.0
AXIS_MAX = 1.0


class ScoreContractError(ValueError):
    """A scorer returned a result that breaks the contract."""


@dataclass(frozen=True)
class EvidenceSpan:
    """A quoted passage supporting a score: `quote == text[start:end]` of the scored text."""

    start: int
    end: int
    quote: str


#: What a blend rests on besides the source prior (`ScoreBasisSchema` in packages/shared).
Basis = Literal["llm", "classifier", "prior"]


@dataclass(frozen=True)
class ScoreResult:
    """One scorer's score for one text on one axis."""

    axis: AxisId
    #: Position on the axis, -1 to 1.
    score: float
    #: Scorer confidence, 0 to 1.
    confidence: float
    evidence: tuple[EvidenceSpan, ...]
    #: Version of the scorer that produced this result, e.g. "llm-rubric@1.2.0".
    scorer_version: str
    #: False when no labelled evaluation set exists yet for this country/language.
    calibrated: bool
    #: Only on a blend of two or more LLM judges: the spread of their scores (#30).
    disagreement: float | None = None
    #: Only on a blend: what it rests on besides the source prior, "llm", "classifier"
    #: (a trained model stood in for the LLMs) or "prior" (#694).
    basis: Basis | None = None
    #: Only from an LLM: up to two topic ids the text is about, main one first (#855).
    #: Not part of the score.
    categories: tuple[str, ...] = ()


class Scorer(Protocol):
    #: Stored with every score; bump it on any change to how the scorer scores.
    version: str
    #: Axes this scorer can score.
    axes: frozenset[AxisId]

    async def score(self, text: str, *, language: str, country: str, axis: AxisId) -> ScoreResult:
        """Score `text` (BCP 47 `language`, ISO 3166-1 alpha-2 `country`) on `axis`.

        Raises ValueError if `axis` is not in `axes`. Must accept any language.
        """
        ...


def check_score(result: ScoreResult, *, text: str, axis: AxisId, scorer_version: str) -> None:
    """Raise ScoreContractError unless `result` is a valid score of `text` on `axis`."""

    def fail(reason: str) -> None:
        raise ScoreContractError(f"{scorer_version} on {axis}: {reason}")

    if result.axis != axis:
        fail(f"returned axis {result.axis!r}")
    if result.scorer_version != scorer_version:
        fail(f"returned scorer_version {result.scorer_version!r}")
    # ScoreSchema's z.number() takes ints and floats but not booleans (bool subclasses int).
    for name in ("score", "confidence"):
        value = getattr(result, name)
        if isinstance(value, bool) or not isinstance(value, int | float):
            fail(f"{name} {value!r} is not a number")
    if not AXIS_MIN <= result.score <= AXIS_MAX:  # also rejects NaN
        fail(f"score {result.score} outside [{AXIS_MIN}, {AXIS_MAX}]")
    if not 0.0 <= result.confidence <= 1.0:
        fail(f"confidence {result.confidence} outside [0, 1]")
    if not isinstance(result.calibrated, bool):
        fail("calibrated is not a bool")
    for span in result.evidence:
        if not 0 <= span.start < span.end <= len(text):
            fail(f"span [{span.start}, {span.end}) outside the text")
        if text[span.start : span.end] != span.quote:
            fail(f"span [{span.start}, {span.end}) quote does not match the text")


#: scorer_version prefix of the trained classifiers (`worker.classifier_scorer`).
CLASSIFIER_PREFIX = "clf-"


def is_classifier(scorer_version: str) -> bool:
    """A trained classifier's result: a blend component, but not an LLM judge."""
    return scorer_version.startswith(CLASSIFIER_PREFIX)


#: scorer_version prefixes of the LLM rubric scorers.
LLM_PREFIXES = ("llm-rubric@", "gemini-rubric@")


def is_llm(scorer_version: str) -> bool:
    """An LLM judge's own result, not a blend that contains it."""
    return scorer_version.startswith(LLM_PREFIXES)


class ScorerRegistry:
    """Scorers enabled per axis, in the order they were enabled."""

    def __init__(self) -> None:
        self._by_axis: dict[AxisId, list[Scorer]] = {axis: [] for axis in AXIS_IDS}

    def enable(self, scorer: Scorer, axes: Iterable[AxisId] | None = None) -> None:
        """Enable `scorer` on `axes` (default: every axis it supports)."""
        targets = list(dict.fromkeys(scorer.axes if axes is None else axes))
        for axis in targets:
            if axis not in scorer.axes:
                raise ValueError(f"{scorer.version} does not score {axis!r}")
            if any(s.version == scorer.version for s in self._by_axis[axis]):
                raise ValueError(f"{scorer.version} is already enabled on {axis!r}")
        for axis in targets:
            self._by_axis[axis].append(scorer)

    def enabled(self, axis: AxisId) -> list[Scorer]:
        """Scorers enabled on `axis`."""
        return list(self._by_axis[axis])


class DummyScorer:
    """Deterministic stand-in for tests and local runs; not a real bias measure.

    The score is derived from a hash of the text, the evidence is the first sentence,
    and results are never calibrated.
    """

    version = "dummy@1.0.0"
    axes: frozenset[AxisId] = frozenset(AXIS_IDS)

    async def score(self, text: str, *, language: str, country: str, axis: AxisId) -> ScoreResult:
        if axis not in self.axes:
            raise ValueError(f"{self.version} does not score {axis!r}")
        stripped = text.strip()
        if not stripped:
            return ScoreResult(axis, 0.0, 0.0, (), self.version, calibrated=False)
        digest = hashlib.sha256(f"{axis}\0{text}".encode()).digest()
        score = int.from_bytes(digest[:4]) / 0xFFFFFFFF * 2 - 1
        start = text.index(stripped[0])
        end = start + len(stripped)
        for mark in ".!?。":
            stop = text.find(mark, start)
            if stop != -1:
                end = min(end, stop + 1)
        span = EvidenceSpan(start, end, text[start:end])
        return ScoreResult(axis, score, 0.5, (span,), self.version, calibrated=False)
