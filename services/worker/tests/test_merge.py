"""Nightly event merge and the AMI report (#491).

The cross-language test uses the real BGE-M3 vectors of
tests/fixtures/embeddings/events_sample.json. A strict cluster threshold splits the
Turkish rate-hike story from its English and German coverage; the nightly merge joins
them and leaves the ECB decision, a related but different event, alone. It runs on the
in-memory store and, when DATABASE_URL is set, on Postgres.
"""

import json
import math
import uuid
from collections.abc import Sequence
from datetime import timedelta
from typing import Any, Protocol

import pytest
from psycopg_pool import AsyncConnectionPool

from worker.cluster import CLUSTER_WINDOW, ClusterStore, cluster_pending
from worker.config import Settings
from worker.event_eval import (
    SAMPLE,
    STRICT_CLUSTER_THRESHOLD,
    T0,
    MemoryEventStore,
    adjusted_mutual_info,
    evaluate,
    false_merge_pairs,
    main,
)
from worker.merge import (
    Merge,
    MergeResult,
    MergeStore,
    OpenEvent,
    article_entities,
    merge_events,
    named_entities,
    plan_merges,
    weighted_centroid,
)
from worker.store import PostgresClusterStore, PostgresMergeStore, _parse_vector, _vector

DATA = json.loads(SAMPLE.read_text())
MODEL = DATA["model"]
STORIES: dict[str, dict[str, Any]] = {s["key"]: s for s in DATA["stories"]}
SETTINGS = Settings()
THRESHOLD = SETTINGS.event_merge_threshold
MIN_SHARED = SETTINGS.event_merge_min_shared_entities
ids = {key: str(uuid.uuid5(uuid.NAMESPACE_URL, key)) for key in STORIES}
keys = {v: k for k, v in ids.items()}


# --- named entities ---------------------------------------------------------------


def test_entities_are_names_acronyms_and_numbers_in_any_language() -> None:
    en = article_entities(
        "Turkey's central bank raises key interest rate to 50%",
        "The Central Bank of the Republic of Türkiye lifted its rate by 500 basis points.",
    )
    tr = article_entities(
        "Merkez Bankası politika faizini yüzde 50'ye yükseltti",
        "TCMB'nin kararıyla Türkiye Cumhuriyet Merkez Bankası faizi 500 baz puan artırdı.",
    )
    de = article_entities(
        "Erdbeben der Stärke 5,1 vor İzmir", "Die Behörde AFAD meldete keine Toten."
    )
    # Sentence-initial words are dropped ("Turkey's", "The", "Merkez"), unless acronyms.
    assert en == {"cent", "bank", "repu", "turk", "50", "500"}
    assert tr == {"tcmb", "turk", "cumh", "merk", "bank", "50", "500"}
    assert len(en & tr) == 4  # Türkiye, bank(ası), 50, 500
    # İ folds to i, the decimal comma becomes a point, single digits are dropped.
    assert de == {"star", "5.1", "izmi", "afad", "beho", "tote"}
    assert named_entities("Magnitude 5.1 quake near Izmir") & de == {"5.1", "izmi"}
    assert named_entities("Valilik, Iğdır'da 3 kişinin yaralandığını açıkladı.") == {"igdi"}
    assert named_entities("Iğdır'da deprem; Van'da hasar yok.") == set()  # sentence starts


# --- planning (pure) --------------------------------------------------------------


def _event(id_: str, centroid: Sequence[float], count: int, *entities: str) -> OpenEvent:
    return OpenEvent(id_, list(centroid), count, frozenset(entities))


def test_merges_need_close_centroids_and_shared_entities() -> None:
    near = [1.0, 0.1]
    events = [
        _event("a", [1.0, 0.0], 3, "galat", "fener", "istan"),
        _event("b", near, 1, "galat", "fener"),  # close and shares 2: merged into a
        _event("c", near, 5, "galat"),  # close but shares only 1
        _event("d", [0.0, 1.0], 1, "galat", "fener", "istan"),  # shares 3 but far
    ]
    assert plan_merges(events, threshold=0.9, min_shared=2) == [Merge("a", ("b",))]
    assert plan_merges(events, threshold=0.9, min_shared=1) == [Merge("c", ("a", "b"))]
    assert plan_merges(events, threshold=0.9, min_shared=4) == []


def test_each_merge_rechecks_the_grown_event() -> None:
    # a-b = 0.8, b-c = 0.96, a-c = 0.6. b-c merges first (one article each: the
    # smaller id is kept); the queued a-b pair is then re-checked as a vs b+c (0.707).
    events = [
        _event("a", [1.0, 0.0], 4, "x", "y"),
        _event("b", [0.8, 0.6], 1, "x", "y"),
        _event("c", [0.6, 0.8], 1, "x", "y"),
    ]
    assert plan_merges(events, threshold=0.78, min_shared=2) == [Merge("b", ("c",))]
    # Low enough for a vs b+c: everything goes to a, the event with more articles.
    assert plan_merges(events, threshold=0.70, min_shared=2) == [Merge("a", ("b", "c"))]


def test_weighted_centroid() -> None:
    assert weighted_centroid([([1.0, 0.0], 3), ([0.0, 1.0], 1)]) == [0.75, 0.25]
    with pytest.raises(ValueError):
        weighted_centroid([([1.0], 0)])


# --- merge job on real vectors, in memory and on Postgres ---------------------------


class Backend(Protocol):
    @property
    def cluster_store(self) -> ClusterStore: ...

    @property
    def merge_store(self) -> MergeStore: ...

    async def add(self, key: str, hours: float, model: str = MODEL) -> None: ...

    async def snapshot(self) -> dict[frozenset[str], tuple[int, Any, Any, list[float]]]:
        """Member keys -> (article_count, first_seen_at, last_seen_at, centroid)."""
        ...

    async def event_of(self, key: str) -> str:
        """Id of the event the article `key` belongs to."""
        ...

    async def redirects(self) -> dict[str, str]:
        """Absorbed event id -> surviving event id."""
        ...


class MemoryBackend:
    def __init__(self) -> None:
        self.cluster_store = self.merge_store = self.store = MemoryEventStore()

    async def add(self, key: str, hours: float, model: str = MODEL) -> None:
        s = STORIES[key]
        at = T0 + timedelta(hours=hours)
        self.store.add(ids[key], at, s["vector"], model, s["title"], s["summary"])

    async def snapshot(self) -> dict[frozenset[str], tuple[int, Any, Any, list[float]]]:
        members: dict[str, set[str]] = {}
        for article, (event, _) in self.store.members.items():
            members.setdefault(event, set()).add(keys[article])
        return {
            frozenset(members[id_]): (e.count, e.first, e.last, e.centroid)
            for id_, e in self.store.events.items()
        }

    async def event_of(self, key: str) -> str:
        return self.store.event_of(ids[key])

    async def redirects(self) -> dict[str, str]:
        return dict(self.store.redirects)


class PostgresBackend:
    def __init__(self, pool: AsyncConnectionPool[Any], source: str) -> None:
        self.pool, self.source = pool, source
        self.cluster_store = PostgresClusterStore(pool)
        self.merge_store = PostgresMergeStore(pool)

    async def add(self, key: str, hours: float, model: str = MODEL) -> None:
        s = STORIES[key]
        async with self.pool.connection() as conn:
            await conn.execute(
                "INSERT INTO articles (id, source_id, url, title, summary, language, country,"
                " published_at, embedding, embedding_model)"
                " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s::vector, %s)",
                (ids[key], self.source, f"https://wire.example/{key}", s["title"], s["summary"],
                 s["language"], s["country"], T0 + timedelta(hours=hours),
                 _vector(s["vector"]), model),
            )  # fmt: skip

    async def snapshot(self) -> dict[frozenset[str], tuple[int, Any, Any, list[float]]]:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT array_agg(ea.article_id::text), e.article_count, e.first_seen_at,"
                " e.last_seen_at, e.centroid::text FROM events e"
                " JOIN event_articles ea ON ea.event_id = e.id GROUP BY e.id"
            )
            rows = await cur.fetchall()
            cur = await conn.execute("SELECT count(*) FROM events")
            row = await cur.fetchone()
        assert row is not None and row[0] == len(rows)  # no empty events left behind
        return {
            frozenset(keys[a] for a in m): (n, f, la, _parse_vector(c)) for m, n, f, la, c in rows
        }

    async def event_of(self, key: str) -> str:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT event_id::text FROM event_articles WHERE article_id = %s", (ids[key],)
            )
            row = await cur.fetchone()
        assert row is not None
        return str(row[0])

    async def redirects(self) -> dict[str, str]:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT from_event_id::text, to_event_id::text FROM event_redirects"
            )
            return dict(await cur.fetchall())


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


async def cluster(backend: Backend, threshold: float = STRICT_CLUSTER_THRESHOLD) -> None:
    await cluster_pending(backend.cluster_store, model_version=MODEL, threshold=threshold, limit=50)


async def merge(backend: Backend, *, hours: float = 24) -> MergeResult:
    return await merge_events(
        backend.merge_store,
        model_version=MODEL,
        now=T0 + timedelta(hours=hours),
        threshold=THRESHOLD,
        min_shared=MIN_SHARED,
    )


def _close(a: Sequence[float], b: Sequence[float]) -> bool:
    return all(math.isclose(x, y, abs_tol=1e-5) for x, y in zip(a, b, strict=True))


async def test_events_in_different_languages_about_one_happening_are_merged(
    backend: Backend,
) -> None:
    await backend.add("en_rates", 0)
    await backend.add("de_rates", 2)
    await backend.add("tr_rates", 3)
    await backend.add("en_ecb", 4)  # another central bank, same day: must stay apart
    # Strict enough that the Turkish story (0.80 to the en+de centroid) opens its own.
    await cluster(backend, threshold=0.82)
    hike = frozenset({"en_rates", "de_rates", "tr_rates"})
    split_off, kept = await backend.event_of("tr_rates"), await backend.event_of("en_rates")
    assert set(await backend.snapshot()) == {
        frozenset({"en_rates", "de_rates"}),
        frozenset({"tr_rates"}),
        frozenset({"en_ecb"}),
    }

    assert await merge(backend) == MergeResult(events=3, merged=1)

    events = await backend.snapshot()
    assert set(events) == {hike, frozenset({"en_ecb"})}
    count, first, last, centroid = events[hike]
    assert (count, first, last) == (3, T0, T0 + timedelta(hours=3))
    mean = weighted_centroid((STORIES[k]["vector"], 1) for k in sorted(hike))
    assert _close(centroid, mean)
    # The absorbed event's id now leads to the surviving one.
    assert await backend.redirects() == {split_off: kept}
    # A second run finds nothing left to merge.
    assert await merge(backend) == MergeResult(events=2, merged=0)
    assert await backend.snapshot() == events
    assert await backend.redirects() == {split_off: kept}


async def test_chains_of_merges_redirect_to_the_final_event(backend: Backend) -> None:
    stories = ["en_quake", "en_metro", "en_ecb", "tr_metro"]
    for hours, key in enumerate(stories):
        await backend.add(key, hours)
    await cluster(backend, threshold=0.999)  # every article opens its own event
    a, b, c, d = [await backend.event_of(key) for key in stories]
    store = backend.merge_store

    assert await store.merge(Merge(b, (a,))) == 1
    assert await backend.redirects() == {a: b}
    # b is absorbed in turn, along with d: a now skips b and goes straight to c.
    assert await store.merge(Merge(c, (b, d))) == 2
    assert await backend.redirects() == {a: c, b: c, d: c}
    assert len(await backend.snapshot()) == 1


async def test_only_open_events_of_the_same_model_are_merged(backend: Backend) -> None:
    await backend.add("en_quake", 0)
    await backend.add("tr_quake", 1, model="other-model@1")
    await backend.add("en_metro", 2)
    await cluster(backend)
    await cluster_pending(
        backend.cluster_store, model_version="other-model@1", threshold=0.8, limit=10
    )
    await backend.add("tr_metro", 2 + CLUSTER_WINDOW.total_seconds() / 3600 + 1)
    await cluster(backend)
    # The metro events are 10 days apart, so the first is closed by the time of the
    # merge; the quake events use different models.
    now = 2 + CLUSTER_WINDOW.total_seconds() / 3600 + 2
    assert await merge(backend, hours=now) == MergeResult(events=1, merged=0)
    assert len(await backend.snapshot()) == 4


async def test_merge_skips_events_another_run_already_absorbed() -> None:
    store = MemoryEventStore()
    assert await store.merge(Merge("gone", ("also-gone",))) == 0


# --- AMI ----------------------------------------------------------------------------


def test_ami_matches_scikit_learn() -> None:
    # Reference values from sklearn.metrics.adjusted_mutual_info_score (arithmetic).
    assert adjusted_mutual_info(
        [0, 0, 0, 1, 1, 1, 2, 2], [0, 0, 1, 1, 2, 2, 2, 2]
    ) == pytest.approx(0.2745416497368333)
    assert adjusted_mutual_info(["a", "a", "b", "b", "c"], [1, 1, 1, 2, 2]) == pytest.approx(
        0.1058917157629293
    )
    assert adjusted_mutual_info([0, 0, 1, 1], [0, 1, 0, 1]) == pytest.approx(-0.5)
    # Renaming clusters does not matter; trivial partitions score 1.
    assert adjusted_mutual_info(["x", "x", "y"], [7, 7, 3]) == pytest.approx(1.0)
    assert adjusted_mutual_info([1, 1], [2, 2]) == 1.0
    with pytest.raises(ValueError):
        adjusted_mutual_info([1], [1, 2])


def test_sample_is_labelled_and_multilingual() -> None:
    stories = DATA["stories"]
    assert {"en", "tr", "de"} <= {s["language"] for s in stories}
    assert all(len(s["vector"]) == len(stories[0]["vector"]) for s in stories)
    # Every gold event but one has coverage in at least two languages.
    by_event: dict[str, set[str]] = {}
    for s in stories:
        by_event.setdefault(s["event"], set()).add(s["language"])
    assert sum(len(langs) < 2 for langs in by_event.values()) <= 1


async def test_merge_repairs_split_events_on_the_sample() -> None:
    strict = await evaluate(
        DATA,
        cluster_threshold=STRICT_CLUSTER_THRESHOLD,
        merge_threshold=THRESHOLD,
        min_shared=MIN_SHARED,
    )
    assert strict.clustered_events > strict.merged_events
    assert strict.merged_ami > strict.clustered_ami
    default = await evaluate(
        DATA,
        cluster_threshold=SETTINGS.cluster_similarity_threshold,
        merge_threshold=THRESHOLD,
        min_shared=MIN_SHARED,
    )
    # The merge never makes the default run worse.
    assert default.merged_ami >= default.clustered_ami


def test_false_merge_pairs_counts_only_pairs_the_merge_joined() -> None:
    gold = ["a", "a", "b", "c"]
    clustered = [1, 2, 3, 4]
    # 1+2 is a right merge; 3 joining them adds two wrong pairs; 4 stays alone.
    assert false_merge_pairs(gold, clustered, [1, 1, 1, 4]) == 2
    # A wrong pair the cluster step already made is not the merge's fault.
    assert false_merge_pairs(gold, [1, 1, 1, 4], [1, 1, 1, 4]) == 0


async def test_evaluate_uses_the_given_entity_extractor() -> None:
    def none(title: str, summary: str | None) -> frozenset[str]:
        return frozenset()

    def everything(title: str, summary: str | None) -> frozenset[str]:
        return frozenset({"x", "y"})

    runs = {
        name: await evaluate(
            DATA,
            cluster_threshold=STRICT_CLUSTER_THRESHOLD,
            merge_threshold=0.40,
            min_shared=MIN_SHARED,
            entities=fn,
        )
        for name, fn in {
            "none": none,
            "everything": everything,
            "heuristic": article_entities,
        }.items()
    }
    # No entities: nothing merges. Shared entities everywhere: the loose centroid
    # threshold alone decides, and joins different events.
    assert runs["none"].merged_events == runs["none"].clustered_events
    assert runs["none"].false_merge_pairs == 0
    assert runs["everything"].false_merge_pairs > runs["heuristic"].false_merge_pairs


def test_report_command_prints_ami(capsys: pytest.CaptureFixture[str]) -> None:
    main([str(SAMPLE)])
    out = capsys.readouterr().out
    assert "languages de, en, tr" in out
    assert out.count("AMI") >= 2
    rows = [line for line in out.splitlines() if "|" in line and "AMI" not in line]
    assert len(rows) == 2
