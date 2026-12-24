"""Category step: tag articles with the reader-facing categories (#461).

Two free signals, no LLM:

1. The outlet's own section. The article's URL (subdomain and path) is matched against the
   section names in `data/topics/categories.yaml`; only if it names no category are the feed's
   categories tried. URL first because feeds often list loose keywords there.
2. The event. An article without a usable section takes the categories that more than half
   of the sectioned articles in its event have, so other outlets covering the same story
   (in any language) fill the gap.

An article gets at most `MAX_CATEGORIES`, the main one first. One with neither signal stays
without a category, and the topic filter leaves it out.

Every run works out the categories of all recent articles afresh and writes only what changed,
so tags follow an event as it grows and a new assigner version replaces the old one's rows.
Rows written by any other assigner (e.g. set by hand) are left alone.
"""

import re
from collections import Counter, defaultdict
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path
from typing import Protocol
from urllib.parse import unquote, urlsplit

from worker.config import data_dir
from worker.topics import CATEGORY_PARTS, normalise_term

#: Bump when the matching rules or `categories.yaml` change.
SECTION_ASSIGNER = "topic-section@1.0.0"
EVENT_ASSIGNER = "topic-event@1.0.0"
ASSIGNERS = (SECTION_ASSIGNER, EVENT_ASSIGNER)
#: What `assigned_by` starts with for rows this step owns, whatever their version.
ASSIGNER_NAMES = tuple(a.split("@")[0] for a in ASSIGNERS)

MAX_CATEGORIES = 2
#: Articles published longer ago keep the categories they have.
CATEGORY_WINDOW = timedelta(days=14)

_SEPARATORS = re.compile(r"[\s_-]+")


def categories_file() -> Path:
    """`categories.yaml` in TOPICS_DIR, or `data/topics` in the source checkout."""
    return data_dir("TOPICS_DIR", "data/topics") / "categories.yaml"


def section_key(text: str) -> str:
    """`text` as compared: no case or accents; spaces, `-` and `_` alike."""
    return _SEPARATORS.sub("-", normalise_term(text).replace("ł", "l")).strip("-")


@dataclass(frozen=True)
class Assignment:
    """One category of an article, as stored in `article_topics`."""

    topic_id: str
    assigned_by: str
    #: Share of the event's sectioned articles that have the category; None for a section.
    confidence: float | None = None


@dataclass(frozen=True)
class CategoryItem:
    """A recent article with its signals and the categories this step gave it before."""

    id: str
    url: str
    feed_categories: tuple[str, ...] = ()
    event_id: str | None = None
    current: frozenset[Assignment] = field(default_factory=frozenset)


@dataclass(frozen=True)
class SectionMatcher:
    """Maps an outlet's section names to categories."""

    #: Section key -> category id.
    terms: Mapping[str, str]

    @classmethod
    def build(cls, categories: Mapping[str, Iterable[str]]) -> "SectionMatcher":
        """Raises ValueError when a term is listed under two categories."""
        terms: dict[str, str] = {}
        for category, words in categories.items():
            for key in map(section_key, words):
                if terms.setdefault(key, category) != category:
                    raise ValueError(f"term {key!r} is in both {terms[key]!r} and {category!r}")
        return cls(terms)

    def _lookup(self, names: Iterable[str]) -> list[str]:
        found = (self.terms.get(section_key(n)) for n in names)
        return list(dict.fromkeys(c for c in found if c))[:MAX_CATEGORIES]

    def match(self, url: str, feed_categories: Iterable[str] = ()) -> list[str]:
        """Categories named by the URL, else by the feed's categories; main one first."""
        parts = urlsplit(url)
        subdomains = (parts.hostname or "").split(".")[:-2]
        path = [unquote(segment) for segment in parts.path.split("/")]
        return self._lookup([*subdomains, *path]) or self._lookup(
            part for c in feed_categories for part in [c, *CATEGORY_PARTS.split(c)]
        )


def assign(items: Sequence[CategoryItem], matcher: SectionMatcher) -> dict[str, list[Assignment]]:
    """The categories of every article in `items`, by article id."""
    sections = {i.id: matcher.match(i.url, i.feed_categories) for i in items}
    votes: defaultdict[str, Counter[str]] = defaultdict(Counter)
    voters: Counter[str] = Counter()
    for item in items:
        if item.event_id and sections[item.id]:
            votes[item.event_id].update(sections[item.id])
            voters[item.event_id] += 1
    result: dict[str, list[Assignment]] = {}
    for item in items:
        if sections[item.id]:
            result[item.id] = [Assignment(c, SECTION_ASSIGNER) for c in sections[item.id]]
            continue
        event = item.event_id or ""
        # Sorted by votes, then id, so equal counts give the same answer on every run.
        ranked = sorted(votes[event].items(), key=lambda v: (-v[1], v[0]))
        result[item.id] = [
            Assignment(c, EVENT_ASSIGNER, round(n / voters[event], 3))
            for c, n in ranked[:MAX_CATEGORIES]
            if n * 2 > voters[event]
        ]
    return result


class CategoryStore(Protocol):
    async def recent_articles(self, since: datetime) -> list[CategoryItem]:
        """Articles published at or after `since`, with this step's current rows."""
        ...

    async def replace_categories(self, changes: Mapping[str, Sequence[Assignment]]) -> None:
        """Replace this step's rows of each article (by id) with the given ones."""
        ...


@dataclass(frozen=True)
class CategoriseResult:
    """Counts from one run."""

    #: Recent articles looked at.
    articles: int = 0
    #: Of those, articles with at least one category.
    categorised: int = 0
    #: Articles whose categories changed this run.
    changed: int = 0


async def categorise_recent(
    store: CategoryStore, matcher: SectionMatcher, *, now: datetime
) -> CategoriseResult:
    """Bring the categories of articles from the last `CATEGORY_WINDOW` up to date."""
    items = await store.recent_articles(now - CATEGORY_WINDOW)
    wanted = assign(items, matcher)
    changes = {i.id: wanted[i.id] for i in items if frozenset(wanted[i.id]) != i.current}
    if changes:
        await store.replace_categories(changes)
    return CategoriseResult(
        articles=len(items),
        categorised=sum(bool(a) for a in wanted.values()),
        changed=len(changes),
    )
