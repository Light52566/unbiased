"""Per-country scale anchors: where a country's main parties sit on the economic and social axes.

The centre differs by country, so each country's scale is anchored on its own parties.
Anchors live in `data/anchors/<cc>.yaml` (see data/anchors/README.md). Positions are copied
verbatim from a cited dataset (Chapel Hill Expert Survey, Manifesto Project, …) on that
dataset's own scale; `load_anchors` validates them and maps them linearly onto our -1..1
axes. `anchors_prompt` renders the block the rubric prompt injects for a country.

`CountryAnchors.digest` changes whenever the file does. Scorers that inject anchors must
treat a new digest like any other change to how they score (bump `scorer_version`).
"""

import hashlib
from datetime import date
from pathlib import Path
from typing import Literal, Self

import yaml
from pydantic import BaseModel, ConfigDict, Field, HttpUrl, ValidationError, model_validator

from worker.config import data_dir
from worker.scoring import AxisId

#: Repo-level anchor files. Callers running outside the repo pass their own directory.
ANCHORS_DIR = data_dir("ANCHORS_DIR", "data/anchors")

#: Axes that have party anchors. government_alignment is relative to whoever governs.
AnchoredAxis = Literal["economic", "social"]
ANCHORED_AXES: tuple[AnchoredAxis, ...] = ("economic", "social")

_POLES: dict[AnchoredAxis, tuple[str, str]] = {
    "economic": ("left", "right"),
    "social": ("libertarian", "authoritarian"),
}


class AnchorError(ValueError):
    """An anchor file is missing a required field, inconsistent or unreadable."""


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class AnchorSource(_Strict):
    """A dataset positions are copied from, on its own scale."""

    id: str = Field(min_length=1)
    name: str = Field(min_length=1)
    url: HttpUrl
    retrieved: date
    #: The dataset's scale for both axes: low = left / libertarian, high = right / authoritarian.
    scale: tuple[float, float]

    @model_validator(mode="after")
    def _scale_increases(self) -> Self:
        if self.scale[0] >= self.scale[1]:
            raise ValueError(f"scale {list(self.scale)} must be [low, high] with low < high")
        return self


class AnchorParty(_Strict):
    name: str = Field(min_length=1)
    abbrev: str = Field(min_length=1)
    #: Raw positions on the source's scale; null when the source does not rate this axis.
    economic: float | None = None
    social: float | None = None
    source: str = Field(min_length=1)


class AnchorFile(_Strict):
    country: str = Field(pattern=r"^[A-Z]{2}$")
    #: True when no dataset covers the country well enough and an expert panel must place parties.
    expert_panel: bool = False
    note: str | None = None
    sources: list[AnchorSource] = []
    parties: list[AnchorParty] = []

    @model_validator(mode="after")
    def _consistent(self) -> Self:
        by_id = {s.id: s for s in self.sources}
        if len(by_id) != len(self.sources):
            raise ValueError("source ids must be unique")
        if not self.parties and not self.expert_panel:
            raise ValueError("list parties, or set expert_panel: true")
        for p in self.parties:
            src = by_id.get(p.source)
            if src is None:
                raise ValueError(f"party {p.abbrev}: unknown source {p.source!r}")
            if p.economic is None and p.social is None:
                raise ValueError(f"party {p.abbrev}: needs an economic or social position")
            low, high = src.scale
            for axis in ANCHORED_AXES:
                value = getattr(p, axis)
                if value is not None and not low <= value <= high:
                    raise ValueError(f"party {p.abbrev}: {axis} {value} outside {list(src.scale)}")
        return self


class CountryAnchors(BaseModel):
    model_config = ConfigDict(frozen=True)

    file: AnchorFile
    #: sha256 of the file's bytes.
    digest: str

    def position(self, party: AnchorParty, axis: AnchoredAxis) -> float | None:
        """`party`'s position on `axis`, mapped from its source's scale onto -1..1."""
        value = party.economic if axis == "economic" else party.social
        if value is None:
            return None
        low, high = next(s.scale for s in self.file.sources if s.id == party.source)
        return (value - low) / (high - low) * 2 - 1


def load_anchors(country: str, directory: Path = ANCHORS_DIR) -> CountryAnchors | None:
    """Anchors for ISO 3166-1 alpha-2 `country`, or None when it has no anchor file.

    Raises AnchorError when the file exists but is invalid.
    """
    path = directory / f"{country.lower()}.yaml"
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        return None
    try:
        file = AnchorFile.model_validate(yaml.safe_load(raw))
    except (yaml.YAMLError, ValidationError) as e:
        raise AnchorError(f"{path.name}: {e}") from e
    if file.country != country.upper():
        raise AnchorError(f"{path.name}: country {file.country!r} does not match the file name")
    return CountryAnchors(file=file, digest=hashlib.sha256(raw).hexdigest())


def render_anchors(anchors: CountryAnchors | None, country: str, axis: AxisId) -> str:
    """The anchor block of the rubric prompt for `country` on `axis`."""
    country = country.upper()
    anchored: AnchoredAxis
    if axis == "economic" or axis == "social":
        anchored = axis
    else:
        return f"No party anchors are used for the {axis} axis."
    low, high = _POLES[anchored]
    rows: list[tuple[float, str]] = []
    if anchors is not None:
        names = {s.id: s.name for s in anchors.file.sources}
        for p in anchors.file.parties:
            pos = anchors.position(p, anchored)
            if pos is not None:
                rows.append((pos, f"- {p.abbrev} ({p.name}): {pos:+.2f} [{names[p.source]}]"))
    if not rows:
        reason = (
            "its parties await placement by an expert panel"
            if anchors is not None and anchors.file.expert_panel
            else "no party anchors exist for it yet"
        )
        return (
            f"Country {country}: {reason}. Score {axis} on the general scale "
            f"(-1 = {low}, +1 = {high}) and lower your confidence."
        )
    lines = [
        f"Country {country} anchors on the {axis} axis (-1 = {low}, +1 = {high}).",
        "Place the article relative to where these parties sit, not to another country's centre:",
        *(line for _, line in sorted(rows)),
    ]
    return "\n".join(lines)


def anchors_prompt(country: str, axis: AxisId, directory: Path = ANCHORS_DIR) -> str:
    """Load `country`'s anchors and render them for the rubric prompt on `axis`."""
    return render_anchors(load_anchors(country, directory), country, axis)
