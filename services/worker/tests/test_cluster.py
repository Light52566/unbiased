"""Cluster step: articles on one event, in any language, land in one event.

Uses the real BGE-M3 vectors of tests/fixtures/embeddings/bge_m3.json: the same Turkish
rate hike reported in English, Turkish and German, plus unrelated stories. Every test
runs on an in-memory store and, when DATABASE_URL is set, on Postgres.
"""

import json
import math
import uuid
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Protocol

import pytest
from psycopg_pool import AsyncConnectionPool

from worker.cluster import (
    CLUSTER_WINDOW,
    ClusterItem,
    ClusterResult,
    ClusterStore,
    EventMatch,
    cluster_pending,
    updated_centroid,
)
from worker.config import Settings
from worker.embed import MODEL_VERSION
from worker.store import PostgresClusterStore, _parse_vector, _vector

FIXTURE = json.loads((Path(__file__).parent / "fixtures/embeddings/bge_m3.json").read_text())
STORIES: dict[str, dict[str, Any]] = {s["key"]: s for s in FIXTURE["stories"]}
RATE_HIKE = {k for k, s in STORIES.items() if s["event"] == "tr_rate_hike"}
T0 = datetime(2026, 12, 1, 9, 0, tzinfo=UTC)
THRESHOLD = Settings().cluster_similarity_threshold
ids = {key: str(uuid.uuid5(uuid.NAMESPACE_URL, key)) for key in STORIES}
keys = {v: k for k, v in ids.items()}


@dataclass(frozen=True)
class Event:
    members: frozenset[str]
    article_count: int
    first_seen_at: datetime
    last_seen_at: datetime


def _cos(a: Sequence[float], b: Sequence[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b, strict=True))
    return dot / (math.sqrt(sum(x * x for x in a)) * math.sqrt(sum(y * y for y in b)))


@dataclass
class _MemoryEvent:
    centroid: list[float]
    model: str
    count: int
    first: datetime
    last: datetime


@dataclass
class MemoryClusterStore:
    """`ClusterStore` in memory, for tests without Postgres."""

    articles: dict[str, tuple[datetime, list[float], str]] = field(default_factory=dict)
    events: dict[str, _MemoryEvent] = field(default_factory=dict)
    members: dict[str, tuple[str, float]] = field(default_factory=dict)

    async def pending_clusters(
        self, model_version: str, limit: int, *, published_since: datetime | None = None
    ) -> list[ClusterItem]:
        rows = sorted(
            (at, id_, v)
            for id_, (at, v, model) in self.articles.items()
            if model == model_version
            and id_ not in self.members
            and (published_since is None or at >= published_since)
        )
        return [ClusterItem(id_, at, v) for at, id_, v in rows[:limit]]

    async def nearest_event(
        self, vector: Sequence[float], model_version: str, *, since: datetime, until: datetime
    ) -> EventMatch | None:
        open_ = [
            EventMatch(id_, _cos(e.centroid, vector))
            for id_, e in self.events.items()
            if e.model == model_version and e.last >= since and e.first <= until
        ]
        return max(open_, key=lambda m: m.similarity, default=None)

    async def attach(self, item: ClusterItem, match: EventMatch) -> bool:
        if item.id in self.members:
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
        self.events[id_] = _MemoryEvent(list(item.vector), model_version, 1, at, at)
        self.members[item.id] = (id_, 1.0)
        return True


class Backend(Protocol):
    @property
    def store(self) -> ClusterStore: ...

    async def add(self, key: str, published_at: datetime, model: str = MODEL_VERSION) -> None:
        """Store fixture story `key` as an embedded article."""
        ...

    async def snapshot(self) -> list[Event]:
        """Every event with its member story keys."""
        ...

    async def similarity(self, key: str) -> float:
        """`event_articles.similarity` of the story."""
        ...


class MemoryBackend:
    def __init__(self) -> None:
        self.store = MemoryClusterStore()

    async def add(self, key: str, published_at: datetime, model: str = MODEL_VERSION) -> None:
        self.store.articles[ids[key]] = (published_at, STORIES[key]["vector"], model)

    async def snapshot(self) -> list[Event]:
        return sorted(
            (
                Event(
                    frozenset(keys[a] for a, (ev, _) in self.store.members.items() if ev == id_),
                    e.count,
                    e.first,
                    e.last,
                )  # fmt: skip
                for id_, e in self.store.events.items()
            ),
            key=lambda e: sorted(e.members),
        )

    async def similarity(self, key: str) -> float:
        return self.store.members[ids[key]][1]


class PostgresBackend:
    def __init__(self, pool: AsyncConnectionPool[Any], source: str) -> None:
        self.pool = pool
        self.source = source
        self.store = PostgresClusterStore(pool)

    async def add(self, key: str, published_at: datetime, model: str = MODEL_VERSION) -> None:
        s = STORIES[key]
        async with self.pool.connection() as conn:
            await conn.execute(
                "INSERT INTO articles (id, source_id, url, title, summary, language, country,"
                " published_at, embedding, embedding_model)"
                " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s::vector, %s)",
                (ids[key], self.source, f"https://wire.example/{key}", s["title"], s["summary"],
                 s["language"], s["country"], published_at, _vector(s["vector"]), model),
            )  # fmt: skip

    async def snapshot(self) -> list[Event]:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT array_agg(ea.article_id::text), e.article_count, e.first_seen_at,"
                " e.last_seen_at, e.centroid::text FROM events e"
                " JOIN event_articles ea ON ea.event_id = e.id GROUP BY e.id"
            )
            rows = await cur.fetchall()
        assert all(len(_parse_vector(c)) == len(STORIES["en_rates"]["vector"]) for *_, c in rows)
        return sorted(
            (Event(frozenset(keys[a] for a in m), n, f, la) for m, n, f, la, _ in rows),
            key=lambda e: sorted(e.members),
        )

    async def similarity(self, key: str) -> float:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT similarity FROM event_articles WHERE article_id = %s", (ids[key],)
            )
            row = await cur.fetchone()
        assert row is not None
        return float(row[0])


@pytest.fixture
async def postgres_backend(pg_pool: AsyncConnectionPool[Any]) -> PostgresBackend:
    source = str(uuid.uuid4())
    async with pg_pool.connection() as conn:
        await conn.execute("TRUNCATE events CASCADE")
        await conn.execute(
            "INSERT INTO sources (id, name, url, country, language)"
            " VALUES (%s, 'wire', 'https://wire.example/', 'TR', 'tr')",
            (source,),
        )
    return PostgresBackend(pg_pool, source)


@pytest.fixture(params=["memory", "postgres"])
def backend(request: pytest.FixtureRequest) -> Backend:
    """The in-memory store, then Postgres (skipped without DATABASE_URL)."""
    if request.param == "memory":
        return MemoryBackend()
    backend: PostgresBackend = request.getfixturevalue("postgres_backend")
    return backend


async def run(backend: Backend, limit: int = 100) -> ClusterResult:
    return await cluster_pending(
        backend.store, model_version=MODEL_VERSION, threshold=THRESHOLD, limit=limit
    )


def test_updated_centroid_is_the_running_mean() -> None:
    assert updated_centroid([1.0, 0.0], 1, [0.0, 1.0]) == [0.5, 0.5]
    assert updated_centroid([0.5, 0.5], 2, [1.0, 1.0]) == pytest.approx([2 / 3, 2 / 3])
    with pytest.raises(ValueError):
        updated_centroid([1.0], 1, [1.0, 0.0])


async def test_one_event_in_three_languages_and_new_events_for_the_rest(
    backend: Backend,
) -> None:
    # The rate-hike stories first (en, tr, de), then a related but different story
    # (another central bank) and unrelated ones, all within a day.
    order = ["en_rates", "tr_rates", "de_rates", "en_ecb", "en_derby", "tr_quake", "de_flood"]
    assert set(order) == set(STORIES)
    for i, key in enumerate(order):
        await backend.add(key, T0 + timedelta(hours=i))

    assert await run(backend) == ClusterResult(attached=2, opened=5)

    events = await backend.snapshot()
    assert {e.members for e in events} == {
        frozenset({"de_flood"}),
        frozenset({"en_derby"}),
        frozenset({"en_ecb"}),
        frozenset(RATE_HIKE),
        frozenset({"tr_quake"}),
    }
    hike = next(e for e in events if e.members == RATE_HIKE)
    assert hike.article_count == 3
    assert (hike.first_seen_at, hike.last_seen_at) == (T0, T0 + timedelta(hours=2))
    assert all(e.article_count == 1 for e in events if e is not hike)
    assert await backend.similarity("en_rates") == pytest.approx(1.0)
    for key in ("tr_rates", "de_rates"):
        assert THRESHOLD <= await backend.similarity(key) < 1.0


async def test_articles_join_events_opened_earlier_in_later_runs(backend: Backend) -> None:
    await backend.add("tr_rates", T0)
    assert await run(backend) == ClusterResult(opened=1)
    # A story published before the event's first article moves first_seen back.
    await backend.add("de_rates", T0 - timedelta(hours=3))
    await backend.add("en_rates", T0 + timedelta(days=2))
    assert await run(backend) == ClusterResult(attached=2)
    [event] = await backend.snapshot()
    assert event.members == RATE_HIKE
    assert (event.first_seen_at, event.last_seen_at) == (
        T0 - timedelta(hours=3),
        T0 + timedelta(days=2),
    )


async def test_events_older_than_the_window_are_never_attached_to(backend: Backend) -> None:
    await backend.add("en_rates", T0)
    await backend.add("tr_rates", T0 + CLUSTER_WINDOW)
    await backend.add("de_rates", T0 + CLUSTER_WINDOW * 2 + timedelta(seconds=1))
    assert await run(backend) == ClusterResult(attached=1, opened=2)
    # tr_rates came exactly 7 days after en_rates and joined; de_rates came just over
    # 7 days after that event was last seen, so it opened its own.
    events = await backend.snapshot()
    assert {e.members for e in events} == {
        frozenset({"de_rates"}),
        frozenset({"en_rates", "tr_rates"}),
    }


async def test_articles_older_than_the_window_are_left_out(backend: Backend) -> None:
    now = T0 + timedelta(days=30)
    # Turkish and German stories from weeks ago (e.g. freed by the prune), then one new.
    await backend.add("tr_quake", T0)
    await backend.add("de_flood", now - CLUSTER_WINDOW - timedelta(seconds=1))
    await backend.add("tr_rates", now - CLUSTER_WINDOW)
    await backend.add("de_rates", now)
    # Old stories do not fill the batch ahead of newer ones.
    first = await cluster_pending(
        backend.store, model_version=MODEL_VERSION, threshold=THRESHOLD, limit=1, now=now
    )
    assert first == ClusterResult(opened=1)
    assert await cluster_pending(
        backend.store, model_version=MODEL_VERSION, threshold=THRESHOLD, limit=10, now=now
    ) == ClusterResult(attached=1)
    assert [e.members for e in await backend.snapshot()] == [frozenset({"de_rates", "tr_rates"})]


async def test_rerunning_never_attaches_an_article_twice(backend: Backend) -> None:
    for i, key in enumerate(sorted(STORIES)):
        await backend.add(key, T0 + timedelta(minutes=i))
    # Two batches, then a re-run that finds nothing left to do.
    first = await run(backend, limit=4)
    second = await run(backend, limit=100)
    assert first.attached + first.opened == 4
    assert second.attached + second.opened == len(STORIES) - 4
    before = await backend.snapshot()
    assert await run(backend) == ClusterResult()
    assert await backend.snapshot() == before
    assert sum(e.article_count for e in before) == len(STORIES)

    # A run that read the article as pending before another one stored it (a race)
    # changes nothing.
    hike = next(e for e in before if e.members == RATE_HIKE)
    item = ClusterItem(ids["tr_rates"], T0 + timedelta(days=1), STORIES["tr_rates"]["vector"])
    match = await backend.store.nearest_event(
        item.vector, MODEL_VERSION, since=T0, until=T0 + timedelta(days=2)
    )
    assert match is not None
    assert not await backend.store.attach(item, match)
    assert not await backend.store.open_event(item, MODEL_VERSION)
    after = await backend.snapshot()
    assert after == before
    assert next(e for e in after if e.members == RATE_HIKE) == hike


async def test_vectors_of_other_models_are_neither_clustered_nor_compared(
    backend: Backend,
) -> None:
    await backend.add("en_rates", T0, model="other-model@1")
    await backend.add("tr_rates", T0 + timedelta(hours=1))
    assert await run(backend) == ClusterResult(opened=1)
    assert [e.members for e in await backend.snapshot()] == [frozenset({"tr_rates"})]
    assert await cluster_pending(
        backend.store, model_version="other-model@1", threshold=THRESHOLD, limit=10
    ) == ClusterResult(opened=1)
    assert len(await backend.snapshot()) == 2
