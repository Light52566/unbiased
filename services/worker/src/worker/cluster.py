"""Cluster step: group articles covering the same real-world event, in any language.

Each newly embedded article joins the nearest open event when the cosine similarity of
its vector to the event centroid reaches the threshold (CLUSTER_SIMILARITY_THRESHOLD),
else it opens a new event. An event is open to an article published at most
`CLUSTER_WINDOW` (7 days) after the event was last seen (or before it was first seen),
so an event that has gone quiet is never extended by later coverage; the nightly prune
(`worker.prune`) then deletes it. The centroid is the
running mean of the member vectors; only vectors from the same embedding model are compared.

Articles are handled one at a time, oldest first, so an event opened earlier in a batch
can take later articles of the same batch. Articles published more than `CLUSTER_WINDOW`
before now are never clustered (#620): an event they opened would be quiet already and
the next prune would delete it, so the articles a prune frees would cycle through
short-lived events every night and fill each batch ahead of new articles. An article
belongs to at most one event (a
unique index on `event_articles.article_id`), so re-running the step never attaches an
article twice.
"""

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Protocol

#: How long after an event was last seen it still takes new articles.
CLUSTER_WINDOW = timedelta(days=7)


@dataclass(frozen=True)
class ClusterItem:
    """An embedded article not yet in an event."""

    id: str
    published_at: datetime
    vector: list[float]


@dataclass(frozen=True)
class EventMatch:
    """The open event nearest to an article and its cosine similarity to the centroid."""

    event_id: str
    similarity: float


class ClusterStore(Protocol):
    async def pending_clusters(
        self, model_version: str, limit: int, *, published_since: datetime | None = None
    ) -> list[ClusterItem]:
        """Articles embedded by `model_version` that are in no event, oldest first; only
        those published at or after `published_since` when it is given."""
        ...

    async def nearest_event(
        self, vector: Sequence[float], model_version: str, *, since: datetime, until: datetime
    ) -> EventMatch | None:
        """The event of `model_version` with the most similar centroid among those last
        seen at or after `since` and first seen at or before `until`."""
        ...

    async def attach(self, item: ClusterItem, match: EventMatch) -> bool:
        """Add the article to the event and update its centroid, count and seen times.
        False (and nothing changed) if the article is already in an event."""
        ...

    async def open_event(self, item: ClusterItem, model_version: str) -> bool:
        """Open a new event holding only this article. False (and no event) if the
        article is already in an event."""
        ...


def updated_centroid(centroid: Sequence[float], count: int, vector: Sequence[float]) -> list[float]:
    """Mean of `count` vectors whose mean is `centroid`, plus `vector`."""
    if len(centroid) != len(vector):
        raise ValueError(f"centroid has {len(centroid)} dimensions, vector {len(vector)}")
    return [(c * count + v) / (count + 1) for c, v in zip(centroid, vector, strict=True)]


@dataclass(frozen=True)
class ClusterResult:
    """Counts from one cluster run."""

    #: Articles that joined an existing event.
    attached: int = 0
    #: Articles that opened a new event.
    opened: int = 0
    #: Articles another run put in an event first.
    skipped: int = 0


async def cluster_pending(
    store: ClusterStore,
    *,
    model_version: str,
    threshold: float,
    limit: int,
    window: timedelta = CLUSTER_WINDOW,
    now: datetime | None = None,
) -> ClusterResult:
    """Put up to `limit` embedded articles that are in no event into one.

    With `now`, articles published more than `window` before it are left out. Without
    it (offline evaluation of a fixed sample) every pending article is clustered.
    """
    attached = opened = skipped = 0
    since = None if now is None else now - window
    for item in await store.pending_clusters(model_version, limit, published_since=since):
        match = await store.nearest_event(
            item.vector,
            model_version,
            since=item.published_at - window,
            until=item.published_at + window,
        )
        if match is not None and match.similarity >= threshold:
            ok = await store.attach(item, match)
            attached += ok
        else:
            ok = await store.open_event(item, model_version)
            opened += ok
        skipped += not ok
    return ClusterResult(attached=attached, opened=opened, skipped=skipped)
