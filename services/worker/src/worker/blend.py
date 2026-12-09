"""Inverse-variance blend of several scores of one article on one axis.

Each component's confidence `c` is read as a variance `(1 - c) / c` (axis units), so its
weight is `c / (1 - c)`: confidence 0 (e.g. the neutral prior) adds nothing, and higher
confidence counts for more. The blended variance `1 / sum(weights)` maps back to a
confidence the same way, so the stored `confidence` is the uncertainty band:
`uncertainty_band` turns it back into an interval on the axis.
"""

import hashlib
import math
from collections.abc import Sequence
from dataclasses import dataclass

from worker.scoring import AXIS_MAX, AXIS_MIN

#: Bump on any change to how scores are blended.
BASE_VERSION = "blend@1.0.0"
#: Confidence is capped below 1 so no component gets infinite weight.
MAX_CONFIDENCE = 0.999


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
