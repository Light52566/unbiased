"""Event clustering quality: adjusted mutual information (AMI) on a labelled sample.

The sample (tests/fixtures/embeddings/events_sample.json) holds short news stories in
English, Turkish and German with their real BGE-M3 vectors, a gold `event` label and
an `hours` offset for the publication time. The report clusters them with the cluster
step, then runs the nightly merge, and prints AMI against the gold labels after each:

    uv run python -m worker.event_eval [sample.json]

`MemoryEventStore` (events in memory) backs the report and the tests.
"""

import asyncio
import json
import math
import sys
import uuid
from collections import Counter
from collections.abc import Callable, Hashable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from worker.cluster import ClusterItem, EventMatch, cluster_pending, updated_centroid
from worker.config import Settings
from worker.merge import Merge, OpenEvent, article_entities, cosine, merge_events, weighted_centroid

SAMPLE = Path(__file__).parents[2] / "tests" / "fixtures" / "embeddings" / "events_sample.json"
T0 = datetime(2026, 12, 1, 9, 0, tzinfo=UTC)


def _entropy(counts: Sequence[int], n: int) -> float:
    return -sum(c / n * math.log(c / n) for c in counts if c)


def adjusted_mutual_info(gold: Sequence[Hashable], predicted: Sequence[Hashable]) -> float:
    """AMI of two labellings of the same items, with arithmetic-mean normalisation
    (scikit-learn's default): 1 for identical partitions, about 0 for chance."""
    if len(gold) != len(predicted):
        raise ValueError(f"{len(gold)} gold labels but {len(predicted)} predicted")
    n = len(gold)
    a, b = Counter(gold), Counter(predicted)
    if n == 0 or (len(a) == len(b) == 1) or len(a) == len(b) == n:
        return 1.0
    joint = Counter(zip(gold, predicted, strict=True))
    mi = sum(nij / n * math.log(n * nij / (a[i] * b[j])) for (i, j), nij in joint.items())
    lg = math.lgamma
    emi = 0.0
    for ai in a.values():
        for bj in b.values():
            base = lg(ai + 1) + lg(bj + 1) + lg(n - ai + 1) + lg(n - bj + 1) - lg(n + 1)
            for nij in range(max(1, ai + bj - n), min(ai, bj) + 1):
                log_p = base - (
                    lg(nij + 1) + lg(ai - nij + 1) + lg(bj - nij + 1) + lg(n - ai - bj + nij + 1)
                )
                emi += nij / n * math.log(n * nij / (ai * bj)) * math.exp(log_p)
    mean_h = (_entropy(list(a.values()), n) + _entropy(list(b.values()), n)) / 2
    denominator = mean_h - emi
    if abs(denominator) < 1e-12:
        return 1.0 if abs(mi - emi) < 1e-12 else 0.0
    return (mi - emi) / denominator


@dataclass
class _Event:
    centroid: list[float]
    model: str
    count: int
    first: datetime
    last: datetime


#: Named entities of an article from its title and summary.
EntityExtractor = Callable[[str, str | None], frozenset[str]]


@dataclass
class MemoryEventStore:
    """`ClusterStore` and `MergeStore` in memory."""

    #: article id -> (published_at, vector, model, title, summary)
    articles: dict[str, tuple[datetime, list[float], str, str, str | None]] = field(
        default_factory=dict
    )
    events: dict[str, _Event] = field(default_factory=dict)
    #: article id -> (event id, similarity)
    members: dict[str, tuple[str, float]] = field(default_factory=dict)
    #: absorbed event id -> final surviving event id (`event_redirects`)
    redirects: dict[str, str] = field(default_factory=dict)
    #: How `open_events` finds an article's named entities.
    entities: EntityExtractor = article_entities

    def add(
        self,
        id_: str,
        published_at: datetime,
        vector: list[float],
        model: str,
        title: str = "",
        summary: str | None = None,
    ) -> None:
        self.articles[id_] = (published_at, vector, model, title, summary)

    def event_of(self, article_id: str) -> str:
        return self.members[article_id][0]

    async def pending_clusters(
        self, model_version: str, limit: int, *, published_since: datetime | None = None
    ) -> list[ClusterItem]:
        rows = sorted(
            (at, id_, v)
            for id_, (at, v, model, *_) in self.articles.items()
            if model == model_version
            and id_ not in self.members
            and (published_since is None or at >= published_since)
        )
        return [ClusterItem(id_, at, v) for at, id_, v in rows[:limit]]

    async def nearest_event(
        self, vector: Sequence[float], model_version: str, *, since: datetime, until: datetime
    ) -> EventMatch | None:
        open_ = [
            EventMatch(id_, cosine(e.centroid, vector))
            for id_, e in sorted(self.events.items())
            if e.model == model_version and e.last >= since and e.first <= until
        ]
        return max(open_, key=lambda m: m.similarity, default=None)

    async def attach(self, item: ClusterItem, match: EventMatch) -> bool:
        if item.id in self.members or match.event_id not in self.events:
            return False
        e = self.events[match.event_id]
        e.centroid = updated_centroid(e.centroid, e.count, item.vector)
        e.count += 1
        e.first, e.last = min(e.first, item.published_at), max(e.last, item.published_at)
        self.members[item.id] = (match.event_id, match.similarity)
        return True

    async def open_event(self, item: ClusterItem, model_version: str) -> bool:
        if item.id in self.members:
            return False
        id_ = str(uuid.uuid4())
        at = item.published_at
        self.events[id_] = _Event(list(item.vector), model_version, 1, at, at)
        self.members[item.id] = (id_, 1.0)
        return True

    async def open_events(self, model_version: str, *, since: datetime) -> list[OpenEvent]:
        entities: dict[str, frozenset[str]] = {}
        for article_id, (event_id, _) in self.members.items():
            _, _, _, title, summary = self.articles[article_id]
            entities[event_id] = entities.get(event_id, frozenset()) | self.entities(title, summary)
        return [
            OpenEvent(id_, list(e.centroid), e.count, entities.get(id_, frozenset()))
            for id_, e in sorted(self.events.items())
            if e.model == model_version and e.last >= since
        ]

    async def merge(self, merge: Merge) -> int:
        if merge.keep not in self.events:
            return 0
        keep = self.events[merge.keep]
        gone = [(id_, self.events[id_]) for id_ in merge.absorb if id_ in self.events]
        parts = [(keep.centroid, keep.count), *((e.centroid, e.count) for _, e in gone)]
        keep.centroid = weighted_centroid(parts)
        for id_, e in gone:
            keep.count += e.count
            keep.first, keep.last = min(keep.first, e.first), max(keep.last, e.last)
            del self.events[id_]
        absorbed = {id_ for id_, _ in gone}
        for from_, to in self.redirects.items():
            if to in absorbed:
                self.redirects[from_] = merge.keep
        self.redirects.update(dict.fromkeys(absorbed, merge.keep))
        for article_id, (event_id, similarity) in list(self.members.items()):
            if event_id in absorbed:
                self.members[article_id] = (merge.keep, similarity)
        return len(gone)


#: A stricter cluster threshold than the default, so the cluster step splits events and
#: the report shows how much of that the merge repairs.
STRICT_CLUSTER_THRESHOLD = 0.80


@dataclass(frozen=True)
class AmiRun:
    """AMI after the cluster step alone, then after the nightly merge."""

    cluster_threshold: float
    clustered_events: int
    clustered_ami: float
    merged_events: int
    merged_ami: float
    #: Story pairs from different gold events that the merge put into one event.
    false_merge_pairs: int = 0


def false_merge_pairs(
    gold: Sequence[Hashable], clustered: Sequence[Hashable], merged: Sequence[Hashable]
) -> int:
    """Pairs of items with different gold labels that `clustered` kept apart and `merged`
    put together: the damage done by the merge alone."""
    n = len(gold)
    return sum(
        gold[i] != gold[j] and clustered[i] != clustered[j] and merged[i] == merged[j]
        for i in range(n)
        for j in range(i + 1, n)
    )


async def evaluate(
    sample: dict[str, Any],
    *,
    cluster_threshold: float,
    merge_threshold: float,
    min_shared: int,
    entities: EntityExtractor = article_entities,
) -> AmiRun:
    """Cluster the sample's stories, merge with `entities` as the entity extractor, and
    score both partitions against gold."""
    model = sample["model"]
    stories = sample["stories"]
    store = MemoryEventStore(entities=entities)
    for s in stories:
        published = T0 + timedelta(hours=s["hours"])
        store.add(s["key"], published, s["vector"], model, s["title"], s["summary"])
    await cluster_pending(
        store, model_version=model, threshold=cluster_threshold, limit=len(stories)
    )
    gold = [s["event"] for s in stories]
    clustered = [store.event_of(s["key"]) for s in stories]
    now = max(at for at, *_ in store.articles.values())
    await merge_events(
        store, model_version=model, now=now, threshold=merge_threshold, min_shared=min_shared
    )
    merged = [store.event_of(s["key"]) for s in stories]
    return AmiRun(
        cluster_threshold=cluster_threshold,
        clustered_events=len(set(clustered)),
        clustered_ami=adjusted_mutual_info(gold, clustered),
        merged_events=len(set(merged)),
        merged_ami=adjusted_mutual_info(gold, merged),
        false_merge_pairs=false_merge_pairs(gold, clustered, merged),
    )


async def report(sample: dict[str, Any], settings: Settings) -> str:
    """AMI at the configured cluster threshold and at STRICT_CLUSTER_THRESHOLD."""
    stories = sample["stories"]
    languages = ", ".join(sorted({s["language"] for s in stories}))
    lines = [
        f"sample: {len(stories)} stories, {len({s['event'] for s in stories})} gold events,"
        f" languages {languages}",
        f"merge: EVENT_MERGE_THRESHOLD={settings.event_merge_threshold:.2f},"
        f" EVENT_MERGE_MIN_SHARED_ENTITIES={settings.event_merge_min_shared_entities}",
        "cluster threshold   events  AMI    | after merge: events  AMI    false pairs",
    ]
    for threshold in (settings.cluster_similarity_threshold, STRICT_CLUSTER_THRESHOLD):
        run = await evaluate(
            sample,
            cluster_threshold=threshold,
            merge_threshold=settings.event_merge_threshold,
            min_shared=settings.event_merge_min_shared_entities,
        )
        lines.append(
            f"{run.cluster_threshold:17.2f}   {run.clustered_events:6d}  {run.clustered_ami:.3f}"
            f"  |               {run.merged_events:6d}  {run.merged_ami:.3f}"
            f"  {run.false_merge_pairs:11d}"
        )
    return "\n".join(lines)


def main(argv: Sequence[str] = ()) -> None:
    path = Path(argv[0]) if argv else SAMPLE
    print(asyncio.run(report(json.loads(path.read_text()), Settings())))


if __name__ == "__main__":
    main(sys.argv[1:])
