"""Inverse-variance blend of several scores of one article on one axis.

Each component's confidence `c` is read as a variance `(1 - c) / c` (axis units), so its
weight is `c / (1 - c)`: confidence 0 (e.g. the neutral prior) adds nothing, and higher
confidence counts for more. The blended variance `1 / sum(weights)` maps back to a
confidence the same way, so the stored `confidence` is the uncertainty band:
`uncertainty_band` turns it back into an interval on the axis.

LLM judges have their own lean, so the score step averages two model families (Claude and
Gemini, #30). How far apart they land is their `disagreement`: the spread of their scores.
Above `DISAGREEMENT_THRESHOLD`, `(d / 2)^2` (the judges' variance around their midpoint) is
added to the blended variance, so confidence drops and the band widens.
"""

import hashlib
import math
from collections.abc import Sequence
from dataclasses import dataclass

from worker.scoring import AXIS_MAX, AXIS_MIN

#: Bump on any change to how scores are blended.
BASE_VERSION = "blend@1.1.0"
#: Confidence is capped below 1 so no component gets infinite weight.
MAX_CONFIDENCE = 0.999
#: Spread of the LLM judges' scores (axis units; the axis is 2 wide) above which their
#: disagreement lowers the blended confidence. Changing it changes blends: bump BASE_VERSION.
DISAGREEMENT_THRESHOLD = 0.5


@dataclass(frozen=True)
class Blended:
    score: float
    confidence: float


def weight(confidence: float) -> float:
    """Inverse variance of a component with `confidence`."""
    c = min(max(confidence, 0.0), MAX_CONFIDENCE)
    return c / (1.0 - c)


def blend(components: Sequence[tuple[float, float]]) -> Blended:
    """Blend (score, confidence) pairs; no weight at all gives a neutral 0 at confidence 0."""
    weights = [weight(c) for _, c in components]
    total = sum(weights)
    if total == 0.0:
        return Blended(0.0, 0.0)
    score = sum(w * s for w, (s, _) in zip(weights, components, strict=True)) / total
    score = min(max(score, AXIS_MIN), AXIS_MAX)
    return Blended(score, min(total / (1.0 + total), MAX_CONFIDENCE))


def disagreement(scores: Sequence[float]) -> float | None:
    """Spread (max - min) of the judges' scores; None with fewer than two judges."""
    if len(scores) < 2:
        return None
    return max(scores) - min(scores)


def widen(confidence: float, spread: float | None) -> float:
    """`confidence` lowered for a `spread` above DISAGREEMENT_THRESHOLD: the judges'
    variance around their midpoint, `(spread / 2)^2`, is added to the blended variance."""
    if spread is None or spread <= DISAGREEMENT_THRESHOLD or confidence <= 0.0:
        return confidence
    variance = 1.0 / weight(confidence) + (spread / 2.0) ** 2
    return 1.0 / (1.0 + variance)


def uncertainty_band(score: float, confidence: float) -> tuple[float, float]:
    """One-sigma interval around `score`, clipped to the axis."""
    if confidence <= 0.0:
        return AXIS_MIN, AXIS_MAX
    sigma = math.sqrt(1.0 / weight(confidence))
    return max(score - sigma, AXIS_MIN), min(score + sigma, AXIS_MAX)


def blend_version(component_versions: Sequence[str]) -> str:
    """Version of a blend of these components: a new component set is a new version."""
    h = hashlib.sha256(BASE_VERSION.encode())
    for v in sorted(component_versions):
        h.update(f"\0{v}".encode())
    return f"{BASE_VERSION}+{h.hexdigest()[:12]}"
