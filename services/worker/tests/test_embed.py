"""Embed step: input text, the batch job and the pgvector similar-story query.

The ranking tests use real BGE-M3 vectors stored in fixtures/embeddings/bge_m3.json
(regenerate with tests/make_embedding_fixture.py), so CI needs neither torch nor the model.
"""

import json
import uuid
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest
from psycopg_pool import AsyncConnectionPool

from worker.embed import (
    DIMENSIONS,
    LEAD_CHARS,
    MAX_EMBED_ATTEMPTS,
    MODEL_VERSION,
    BgeM3Embedder,
    EmbedItem,
    EmbedResult,
    embed_input,
    embed_pending,
)
from worker.store import PostgresEmbedStore

FIXTURE = json.loads((Path(__file__).parent / "fixtures/embeddings/bge_m3.json").read_text())
STORIES: list[dict[str, Any]] = FIXTURE["stories"]
NOW = datetime(2026, 12, 8, 12, 0, tzinfo=UTC)
ids = {s["key"]: str(uuid.uuid5(uuid.NAMESPACE_URL, s["key"])) for s in STORIES}
keys = {v: k for k, v in ids.items()}


def item(story: dict[str, Any]) -> EmbedItem:
    return EmbedItem(story["key"], story["title"], story["summary"], None)


class FixtureEmbedder:
    """Returns the stored BGE-M3 vector of each fixture story's embed input."""

    def __init__(self, version: str = MODEL_VERSION) -> None:
        self.version = version
        self.vectors = {embed_input(item(s)): s["vector"] for s in STORIES}
        self.calls = 0

    def embed(self, texts: Sequence[str]) -> list[list[float]]:
        self.calls += 1
        return [self.vectors[t] for t in texts]


# A Turkish story, so the failure paths are exercised on non-English input.
BAD = next(s for s in STORIES if s["language"] == "tr")
BAD_TEXT = embed_input(item(BAD))


def test_fixture_matches_the_pinned_model() -> None:
    assert FIXTURE["model"] == MODEL_VERSION
    assert all(len(s["vector"]) == DIMENSIONS for s in STORIES)
    assert {s["language"] for s in STORIES} == {"en", "tr", "de"}


def test_input_is_title_then_summary() -> None:
    got = embed_input(EmbedItem("1", " Deprem ", "AFAD  açıkladı.\n", "Uzun metin"))
    assert got == "Deprem\nAFAD açıkladı."


def test_input_falls_back_to_the_start_of_the_text() -> None:
    body = "Die Notenbank erhöht den Leitzins. " * 50
    got = embed_input(EmbedItem("1", "Leitzins", None, body))
    title, lead = got.split("\n")
    assert title == "Leitzins"
    assert len(lead) <= LEAD_CHARS
    assert body.startswith(lead)
    assert not lead.endswith(" ")
    assert embed_input(EmbedItem("1", "Nur Titel", None, None)) == "Nur Titel"


@pytest.fixture
async def store(pg_pool: AsyncConnectionPool[Any]) -> PostgresEmbedStore:
    """The fixture stories stored as articles, without embeddings yet."""
    source = str(uuid.uuid4())
    async with pg_pool.connection() as conn:
        await conn.execute(
            "INSERT INTO sources (id, name, url, country, language)"
            " VALUES (%s, 'wire', 'https://wire.example/', 'TR', 'tr')",
            (source,),
        )
        for s in STORIES:
            await conn.execute(
                "INSERT INTO articles (id, source_id, url, title, summary, language, country,"
                " published_at) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
                (ids[s["key"]], source, f"https://wire.example/{s['key']}", s["title"],
                 s["summary"], s["language"], s["country"], NOW),
            )  # fmt: skip
    return PostgresEmbedStore(pg_pool)


async def test_similar_story_query_ranks_translations_first(store: PostgresEmbedStore) -> None:
    assert (await embed_pending(store, FixtureEmbedder(), limit=100)).embedded == len(STORIES)
    event = {s["key"] for s in STORIES if s["event"] == "tr_rate_hike"}
    for key in sorted(event):
        similar = await store.similar_articles(ids[key], limit=len(STORIES))
        ranked = [keys[id_] for id_, _ in similar]
        assert key not in ranked
        # The other two languages' coverage of the same event come first, above
        # even another central-bank story.
        assert set(ranked[:2]) == event - {key}, ranked
        scores = [score for _, score in similar]
        assert scores == sorted(scores, reverse=True)


async def test_vectors_store_their_model_version(store: PostgresEmbedStore) -> None:
    embedder = FixtureEmbedder()
    assert (await embed_pending(store, embedder, limit=3)).embedded == 3
    assert (await embed_pending(store, embedder, limit=100)).embedded == len(STORIES) - 3
    assert await embed_pending(store, embedder, limit=100) == EmbedResult()
    assert embedder.calls == 2
    async with store.pool.connection() as conn:
        cur = await conn.execute("SELECT DISTINCT embedding_model FROM articles")
        assert await cur.fetchall() == [(MODEL_VERSION,)]

    # A new model version re-embeds everything, and its vectors are not compared with
    # the old version's.
    newer = FixtureEmbedder("BAAI/bge-m3@next")
    assert (await embed_pending(store, newer, limit=1)).embedded == 1
    assert len(await store.pending_embeddings(newer.version, 100)) == len(STORIES) - 1
    async with store.pool.connection() as conn:
        cur = await conn.execute("SELECT id::text FROM articles WHERE embedding_model = %s",
                                 (newer.version,))  # fmt: skip
        [(moved,)] = await cur.fetchall()
    assert await store.similar_articles(moved) == []
    other = next(id_ for id_ in ids.values() if id_ != moved)
    assert moved not in {id_ for id_, _ in await store.similar_articles(other)}


async def test_wrong_size_vectors_are_not_stored(store: PostgresEmbedStore) -> None:
    class Short(FixtureEmbedder):
        def embed(self, texts: Sequence[str]) -> list[list[float]]:
            return [[0.0] * 8 for _ in texts]

    assert await embed_pending(store, Short(), limit=10) == EmbedResult(failed=len(STORIES))
    assert len(await store.pending_embeddings(MODEL_VERSION, 100)) == len(STORIES)


async def test_failures_are_recorded_until_the_article_is_given_up(
    store: PostgresEmbedStore, caplog: pytest.LogCaptureFixture
) -> None:
    class OneBad(FixtureEmbedder):
        def embed(self, texts: Sequence[str]) -> list[list[float]]:
            if BAD_TEXT in texts:
                raise RuntimeError("tokenizer crashed")
            return [self.vectors[t] for t in texts]

    bad_id = ids[BAD["key"]]

    async def bad_state() -> tuple[int, bool]:
        async with store.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT embed_attempts, embed_failed_at IS NOT NULL FROM articles WHERE id = %s",
                (bad_id,),
            )
            row = await cur.fetchone()
        assert row is not None
        return row

    embedder = OneBad()
    first = await embed_pending(store, embedder, limit=100)
    assert first == EmbedResult(embedded=len(STORIES) - 1, failed=1)
    assert await bad_state() == (1, False)
    for _ in range(MAX_EMBED_ATTEMPTS - 2):
        assert await embed_pending(store, embedder, limit=100) == EmbedResult(failed=1)
    assert await embed_pending(store, embedder, limit=100) == EmbedResult(failed=1, gave_up=1)
    assert await bad_state() == (MAX_EMBED_ATTEMPTS, True)
    assert f"giving up on article {bad_id}" in caplog.text
    # No longer pending, so it no longer takes a slot in the batch.
    assert await store.pending_embeddings(MODEL_VERSION, 100) == []
    assert await embed_pending(store, embedder, limit=100) == EmbedResult()

    # Retrying clears the marker and the count; a success keeps the count at 0.
    assert await store.retry_embeds([bad_id]) == 1
    assert await bad_state() == (0, False)
    assert (await embed_pending(store, FixtureEmbedder(), limit=100)).embedded == 1
    assert await bad_state() == (0, False)


async def test_a_retried_article_gets_a_full_set_of_attempts(store: PostgresEmbedStore) -> None:
    class OneBad(FixtureEmbedder):
        def embed(self, texts: Sequence[str]) -> list[list[float]]:
            if BAD_TEXT in texts:
                raise RuntimeError("tokenizer crashed")
            return [self.vectors[t] for t in texts]

    bad_id, embedder = ids[BAD["key"]], OneBad()
    await embed_pending(store, embedder, limit=100)
    for _ in range(MAX_EMBED_ATTEMPTS - 1):
        await embed_pending(store, embedder, limit=100)
    assert await store.pending_embeddings(MODEL_VERSION, 100) == []

    assert await store.retry_embeds([bad_id]) == 1
    assert [i.id for i in await store.pending_embeddings(MODEL_VERSION, 100)] == [bad_id]
    results = [await embed_pending(store, embedder, limit=100) for _ in range(MAX_EMBED_ATTEMPTS)]
    assert [r.gave_up for r in results] == [0] * (MAX_EMBED_ATTEMPTS - 1) + [1]
    assert await store.pending_embeddings(MODEL_VERSION, 100) == []
    # Only given-up articles are touched.
    assert await store.retry_embeds([ids[s["key"]] for s in STORIES if s is not BAD]) == 0


class MemoryStore:
    """In-memory EmbedStore: the skip logic needs no database."""

    def __init__(self) -> None:
        self.items = [item(s) for s in STORIES]
        self.saved: dict[str, list[float]] = {}
        self.attempts: dict[str, int] = {}
        self.given_up: set[str] = set()

    async def pending_embeddings(self, model_version: str, limit: int) -> list[EmbedItem]:
        skip = self.saved.keys() | self.given_up
        return [i for i in self.items if i.id not in skip][:limit]

    async def save_embeddings(
        self, model_version: str, vectors: Sequence[tuple[str, list[float]]]
    ) -> None:
        self.saved.update(vectors)

    async def record_embed_failures(self, ids: Sequence[str], max_attempts: int) -> list[str]:
        gave_up = []
        for id_ in ids:
            self.attempts[id_] = self.attempts.get(id_, 0) + 1
            if self.attempts[id_] >= max_attempts:
                self.given_up.add(id_)
                gave_up.append(id_)
        return gave_up


async def test_one_bad_vector_does_not_block_the_batch(caplog: pytest.LogCaptureFixture) -> None:
    class OneBad(FixtureEmbedder):
        def embed(self, texts: Sequence[str]) -> list[list[float]]:
            return [[0.0] * 8 if t == BAD_TEXT else self.vectors[t] for t in texts]

    store = MemoryStore()
    result = await embed_pending(store, OneBad(), limit=100)
    assert result == EmbedResult(embedded=len(STORIES) - 1, failed=1)
    assert set(store.saved) == {s["key"] for s in STORIES} - {BAD["key"]}
    assert f"skipping article {BAD['key']}" in caplog.text


async def test_a_permanently_bad_article_stops_being_pending(
    caplog: pytest.LogCaptureFixture,
) -> None:
    class OneBad(FixtureEmbedder):
        def embed(self, texts: Sequence[str]) -> list[list[float]]:
            self.calls += 1
            return [[0.0] * 8 if t == BAD_TEXT else self.vectors[t] for t in texts]

    store, embedder = MemoryStore(), OneBad()
    results = [await embed_pending(store, embedder, limit=100) for _ in range(MAX_EMBED_ATTEMPTS)]
    assert [r.gave_up for r in results] == [0] * (MAX_EMBED_ATTEMPTS - 1) + [1]
    assert store.attempts == {BAD["key"]: MAX_EMBED_ATTEMPTS}
    assert f"giving up on article {BAD['key']}" in caplog.text
    # Nothing is pending any more, so the embedder is not called again.
    assert await embed_pending(store, embedder, limit=100) == EmbedResult()
    assert embedder.calls == MAX_EMBED_ATTEMPTS


async def test_embedder_error_for_one_article_does_not_fail_the_job(
    caplog: pytest.LogCaptureFixture,
) -> None:
    class Raises(FixtureEmbedder):
        def embed(self, texts: Sequence[str]) -> list[list[float]]:
            self.calls += 1
            if BAD_TEXT in texts:
                raise RuntimeError("tokenizer crashed")
            return [self.vectors[t] for t in texts]

    store, embedder = MemoryStore(), Raises()
    result = await embed_pending(store, embedder, limit=100)
    assert result == EmbedResult(embedded=len(STORIES) - 1, failed=1)
    assert embedder.calls == 1 + len(STORIES)
    assert set(store.saved) == {s["key"] for s in STORIES} - {BAD["key"]}
    assert f"embedding article {BAD['key']} with {MODEL_VERSION} failed" in caplog.text
    assert "tokenizer crashed" in caplog.text


async def test_embedder_error_in_the_count_mismatch_fallback_is_skipped(
    caplog: pytest.LogCaptureFixture,
) -> None:
    class DropsThenRaises(FixtureEmbedder):
        def embed(self, texts: Sequence[str]) -> list[list[float]]:
            if len(texts) > 1:
                return [self.vectors[t] for t in texts[1:]]
            if texts[0] == BAD_TEXT:
                raise RuntimeError("tokenizer crashed")
            return [self.vectors[texts[0]]]

    store = MemoryStore()
    result = await embed_pending(store, DropsThenRaises(), limit=100)
    assert result == EmbedResult(embedded=len(STORIES) - 1, failed=1)
    assert f"embedding article {BAD['key']} with {MODEL_VERSION} failed" in caplog.text


async def test_non_finite_vector_is_skipped() -> None:
    class NaN(FixtureEmbedder):
        def embed(self, texts: Sequence[str]) -> list[list[float]]:
            nan = [float("nan")] * DIMENSIONS
            return [nan if t == BAD_TEXT else self.vectors[t] for t in texts]

    store = MemoryStore()
    assert (await embed_pending(store, NaN(), limit=100)).embedded == len(STORIES) - 1
    assert BAD["key"] not in store.saved


async def test_wrong_vector_count_falls_back_to_one_at_a_time(
    caplog: pytest.LogCaptureFixture,
) -> None:
    class Drops(FixtureEmbedder):
        def embed(self, texts: Sequence[str]) -> list[list[float]]:
            self.calls += 1
            # Drops the bad article's vector, so the batch cannot be matched to articles.
            return [self.vectors[t] for t in texts if t != BAD_TEXT]

    store, embedder = MemoryStore(), Drops()
    assert (await embed_pending(store, embedder, limit=100)).embedded == len(STORIES) - 1
    assert embedder.calls == 1 + len(STORIES)
    assert set(store.saved) == {s["key"] for s in STORIES} - {BAD["key"]}
    assert f"skipping article {BAD['key']}" in caplog.text


def test_bge_m3_reproduces_the_fixture() -> None:
    """Runs only where the `embed` group and the model are installed (not in CI)."""
    pytest.importorskip("sentence_transformers")
    vectors = BgeM3Embedder().embed([embed_input(item(s)) for s in STORIES])
    for story, vector in zip(STORIES, vectors, strict=True):
        assert sum(a * b for a, b in zip(story["vector"], vector, strict=True)) > 0.999
