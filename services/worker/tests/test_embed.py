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
    MODEL_VERSION,
    BgeM3Embedder,
    EmbedItem,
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
    assert await embed_pending(store, FixtureEmbedder(), limit=100) == len(STORIES)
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
    assert await embed_pending(store, embedder, limit=3) == 3
    assert await embed_pending(store, embedder, limit=100) == len(STORIES) - 3
    assert await embed_pending(store, embedder, limit=100) == 0
    assert embedder.calls == 2
    async with store.pool.connection() as conn:
        cur = await conn.execute("SELECT DISTINCT embedding_model FROM articles")
        assert await cur.fetchall() == [(MODEL_VERSION,)]

    # A new model version re-embeds everything, and its vectors are not compared with
    # the old version's.
    newer = FixtureEmbedder("BAAI/bge-m3@next")
    assert await embed_pending(store, newer, limit=1) == 1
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

    with pytest.raises(ValueError):
        await embed_pending(store, Short(), limit=10)
    assert len(await store.pending_embeddings(MODEL_VERSION, 100)) == len(STORIES)


def test_bge_m3_reproduces_the_fixture() -> None:
    """Runs only where the `embed` group and the model are installed (not in CI)."""
    pytest.importorskip("sentence_transformers")
    vectors = BgeM3Embedder().embed([embed_input(item(s)) for s in STORIES])
    for story, vector in zip(STORIES, vectors, strict=True):
        assert sum(a * b for a, b in zip(story["vector"], vector, strict=True)) > 0.999
