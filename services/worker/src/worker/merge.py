"""Nightly event merge: join open events that cover the same happening.

The cluster step (`worker.cluster`) handles one article at a time, so coverage of one
happening can end up in two events: the first articles in another language or from
another angle sit below CLUSTER_SIMILARITY_THRESHOLD and open their own event. Once
a night this step merges two open events (last seen within `CLUSTER_WINDOW`, same
embedding model) when both hold:

- their centroids reach EVENT_MERGE_THRESHOLD (cosine), and
- their member articles share at least EVENT_MERGE_MIN_SHARED_ENTITIES named entities.

Named entities come from a language-agnostic heuristic, not a tagger: acronyms,
capitalised words that do not start a sentence, and numbers. Words are casefolded,
stripped of accents and cut to a `STEM_LENGTH`-character stem, so the names that recur
across languages (Galatasaray, İzmir/Izmir, Turkey/Türkiye/Türk, 37,5/37.5) match.
Generic names ("Merkez Bankası", weekdays, plain nouns that German capitalises) match
too, so the entity check alone does not tell two central-bank decisions apart: the
centroid check does. That is why EVENT_MERGE_THRESHOLD defaults to the cluster
threshold: the merge joins fragments whose centroids are as close as an article must be
to join an event, which the one-at-a-time cluster step can miss, and nothing looser.
A multilingual NER model (spaCy `xx_ent_wiki_sm`) was compared and rejected: see
docs/decisions/0003-event-merge-entities.md.

Merges are greedy, most similar pair first. Each merge re-checks the pair against the
merged events' current centroid and entities, so a chain of loosely related events
does not collapse into one. The event with more articles is kept (on a tie, the
smaller id) and takes the other's articles; its centroid becomes the article-weighted
mean of both.
"""

import heapq
import math
import re
import unicodedata
from collections import defaultdict
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Protocol

from worker.cluster import CLUSTER_WINDOW

#: Characters kept of each entity word: enough to tell names apart, short enough to
#: absorb inflection and suffixes (Türkiye/Türk, Parlament/Parliament, Istanbuler).
STEM_LENGTH = 4
#: Capitalised words shorter than this are dropped (articles, prepositions).
MIN_WORD_LENGTH = 3

_TOKEN = re.compile(r"\d+(?:[.,]\d+)*|[^\W\d_]+")
_SENTENCE_END = re.compile(r"[.!?:;]\s*$")


def _fold(word: str) -> str:
    """Casefolded, without accents; Turkish dotless ı becomes i."""
    decomposed = unicodedata.normalize("NFKD", word.casefold().replace("ı", "i"))
    return "".join(c for c in decomposed if not unicodedata.combining(c))


def named_entities(text: str) -> frozenset[str]:
    """Normalised named-entity keys of `text`: stems of acronyms and of capitalised
    words that do not start a sentence, and numbers of two or more characters (decimal
    comma as point)."""
    keys: set[str] = set()
    previous_end: int | None = None
    for match in _TOKEN.finditer(text):
        token = match.group()
        sentence_start = (
            previous_end is None
            or _SENTENCE_END.search(text, previous_end, match.start()) is not None
        )
        previous_end = match.end()
        if token[0].isdigit():
            if len(token) >= 2:
                keys.add(token.replace(",", "."))
        elif len(token) >= 2 and token.isupper():
            keys.add(_fold(token)[:STEM_LENGTH])  # TCMB, AFAD, EU: even at a sentence start
        elif token[0].isupper() and not sentence_start and len(token) >= MIN_WORD_LENGTH:
            keys.add(_fold(token)[:STEM_LENGTH])
    return frozenset(keys)


def article_entities(title: str, summary: str | None) -> frozenset[str]:
    """Named entities of an article's title and summary, each its own sentence start."""
    return named_entities(title) | named_entities(summary or "")


@dataclass(frozen=True)
class OpenEvent:
    """An event the merge step may join with another."""

    id: str
    centroid: list[float]
    article_count: int
    entities: frozenset[str]


@dataclass(frozen=True)
class Merge:
    """Events to fold into `keep`."""

    keep: str
    absorb: tuple[str, ...]


class MergeStore(Protocol):
    async def open_events(self, model_version: str, *, since: datetime) -> list[OpenEvent]:
        """Events of `model_version` last seen at or after `since`, with the named
        entities of their member articles."""
        ...

    async def merge(self, merge: Merge) -> int:
        """Move the articles of `merge.absorb` into `merge.keep`, update its centroid,
        count and seen times, record each absorbed id as redirecting to `merge.keep`
        (repointing earlier redirects into the absorbed events, so chains resolve in one
        hop), and delete the absorbed events, in one transaction.
        Returns the number of events absorbed (absorbed events already gone are skipped)."""
        ...


def cosine(a: Sequence[float], b: Sequence[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b, strict=True))
    norm = math.sqrt(sum(x * x for x in a)) * math.sqrt(sum(y * y for y in b))
    return dot / norm if norm else 0.0


def weighted_centroid(parts: Iterable[tuple[Sequence[float], int]]) -> list[float]:
    """Mean of several centroids, each weighted by its article count."""
    parts = list(parts)
    total = sum(n for _, n in parts)
    if total <= 0:
        raise ValueError("no articles to average")
    return [sum(c[i] * n for c, n in parts) / total for i in range(len(parts[0][0]))]


@dataclass
class _Group:
    id: str
    centroid: list[float]
    count: int
    entities: frozenset[str]
    absorbed: list[str]


def plan_merges(events: Sequence[OpenEvent], *, threshold: float, min_shared: int) -> list[Merge]:
    """Which events to merge into which (pure; see the module docstring)."""
    groups = {e.id: _Group(e.id, list(e.centroid), e.article_count, e.entities, []) for e in events}
    by_entity: dict[str, set[str]] = defaultdict(set)
    for g in groups.values():
        for key in g.entities:
            by_entity[key].add(g.id)

    heap: list[tuple[float, str, str]] = []

    def push_candidates(id_: str) -> None:
        g = groups[id_]
        shared: dict[str, int] = defaultdict(int)
        for key in g.entities:
            for other in by_entity[key]:
                if other != id_:
                    shared[other] += 1
        for other, n in shared.items():
            if n >= min_shared:
                sim = cosine(g.centroid, groups[other].centroid)
                if sim >= threshold:
                    first, second = sorted((id_, other))
                    heapq.heappush(heap, (-sim, first, second))

    for id_ in sorted(groups):
        push_candidates(id_)

    while heap:
        _, a, b = heapq.heappop(heap)
        if a not in groups or b not in groups:
            continue  # one side was absorbed since the pair was queued
        ga, gb = groups[a], groups[b]
        # Re-check: either side may have grown since the pair was queued.
        if len(ga.entities & gb.entities) < min_shared:
            continue
        if cosine(ga.centroid, gb.centroid) < threshold:
            continue
        keep, gone = (ga, gb) if (ga.count, gb.id) >= (gb.count, ga.id) else (gb, ga)
        keep.centroid = weighted_centroid(
            [(keep.centroid, keep.count), (gone.centroid, gone.count)]
        )
        keep.count += gone.count
        keep.entities |= gone.entities
        keep.absorbed += [gone.id, *gone.absorbed]
        del groups[gone.id]
        for key in gone.entities:
            by_entity[key].discard(gone.id)
        for key in keep.entities:
            by_entity[key].add(keep.id)
        push_candidates(keep.id)

    return sorted(
        (Merge(g.id, tuple(sorted(g.absorbed))) for g in groups.values() if g.absorbed),
        key=lambda m: m.keep,
    )


@dataclass(frozen=True)
class MergeResult:
    """Counts from one merge run."""

    #: Open events compared.
    events: int = 0
    #: Events absorbed into another.
    merged: int = 0


async def merge_events(
    store: MergeStore,
    *,
    model_version: str,
    now: datetime,
    threshold: float,
    min_shared: int,
    window: timedelta = CLUSTER_WINDOW,
) -> MergeResult:
    """Merge the open events that cover the same happening."""
    events = await store.open_events(model_version, since=now - window)
    merged = 0
    for merge in plan_merges(events, threshold=threshold, min_shared=min_shared):
        merged += await store.merge(merge)
    return MergeResult(events=len(events), merged=merged)
