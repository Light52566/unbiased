"""Embed step: one multilingual BGE-M3 vector per article, from its title and lead.

BGE-M3 maps Turkish, German and English coverage of the same event close together, so
the cluster step can group them. Vectors are L2-normalised (cosine distance in pgvector)
and stored with the model version that produced them; changing the model or its revision
re-embeds every article on later runs.
"""

import asyncio
import logging
import math
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Protocol

log = logging.getLogger(__name__)

MODEL_NAME = "BAAI/bge-m3"
#: Pinned Hugging Face revision, so a silent upstream change cannot mix vector spaces.
MODEL_REVISION = "5617a9f61b028005a4858fdac845db406aefb181"
MODEL_VERSION = f"{MODEL_NAME}@{MODEL_REVISION}"
#: Must match EMBEDDING_DIMENSIONS in packages/db.
DIMENSIONS = 1024
#: Characters of summary (or body text) kept as the lead after the title.
LEAD_CHARS = 600
#: Title + lead fit easily; the cap bounds CPU time for unusual inputs.
MAX_TOKENS = 512
#: Failed embed runs (bad vector or embedder error) before an article stops being pending.
MAX_EMBED_ATTEMPTS = 3


@dataclass(frozen=True)
class EmbedItem:
    """An article waiting for an embedding."""

    id: str
    title: str
    summary: str | None
    text: str | None


def embed_input(item: EmbedItem) -> str:
    """Title, then the lead: the feed summary, or the start of the body without one."""
    lead = " ".join((item.summary or item.text or "").split())
    if len(lead) > LEAD_CHARS:
        lead = lead[:LEAD_CHARS].rsplit(" ", 1)[0]
    return f"{item.title.strip()}\n{lead}".strip()


class Embedder(Protocol):
    #: Stored next to every vector this embedder produces.
    version: str

    def embed(self, texts: Sequence[str]) -> list[list[float]]:
        """One normalised vector of DIMENSIONS floats per text. Blocking (CPU bound)."""
        ...


class EmbedStore(Protocol):
    async def pending_embeddings(self, model_version: str, limit: int) -> list[EmbedItem]:
        """Articles with no vector, or one from another model version, that the worker
        has not given up on."""
        ...

    async def record_embed_failures(self, ids: Sequence[str], max_attempts: int) -> list[str]:
        """Count a failed attempt for each article; stop treating those that reach
        `max_attempts` as pending, and return their ids."""
        ...

    async def save_embeddings(
        self, model_version: str, vectors: Sequence[tuple[str, list[float]]]
    ) -> None:
        """Store (article id, vector) pairs and the model version that made them."""
        ...


class BgeM3Embedder:
    """BGE-M3 dense vectors via sentence-transformers (the `embed` dependency group).

    The model (about 2 GB) loads on first use, not at construction.
    """

    version = MODEL_VERSION

    def __init__(self, *, device: str | None = None, batch_size: int = 16) -> None:
        self.device = device
        self.batch_size = batch_size
        self._model: Any = None

    def _load(self) -> Any:
        if self._model is None:
            from sentence_transformers import SentenceTransformer

            log.info("loading %s", MODEL_VERSION)
            model = SentenceTransformer(MODEL_NAME, revision=MODEL_REVISION, device=self.device)
            model.max_seq_length = MAX_TOKENS
            self._model = model
        return self._model

    def embed(self, texts: Sequence[str]) -> list[list[float]]:
        vectors = self._load().encode(
            list(texts), batch_size=self.batch_size, normalize_embeddings=True
        )
        return [[float(x) for x in v] for v in vectors]


def _valid(vector: Sequence[float]) -> bool:
    return len(vector) == DIMENSIONS and all(math.isfinite(x) for x in vector)


async def _embed(embedder: Embedder, items: Sequence[EmbedItem]) -> list[list[float]]:
    # The model runs in a thread so the event loop (other jobs, health) stays responsive.
    return await asyncio.to_thread(embedder.embed, [embed_input(i) for i in items])


@dataclass(frozen=True)
class EmbedResult:
    """Counts from one embed run; the job returns them so failures are visible."""

    #: Articles whose vector was stored.
    embedded: int = 0
    #: Articles that failed this run (bad vector or embedder error).
    failed: int = 0
    #: Of those, articles that reached MAX_EMBED_ATTEMPTS and are no longer pending.
    gave_up: int = 0


async def _embed_one(embedder: Embedder, item: EmbedItem) -> list[float] | None:
    """One article's vector, or None (logged with its id) if the embedder raised."""
    try:
        one = await _embed(embedder, [item])
    except Exception:
        log.exception("embedding article %s with %s failed", item.id, embedder.version)
        return None
    return one[0] if len(one) == 1 else None


async def embed_pending(store: EmbedStore, embedder: Embedder, *, limit: int) -> EmbedResult:
    """Embed up to `limit` pending articles and store their vectors.

    A bad vector (wrong size or non-finite values) is logged with its article id and
    skipped, so one bad item cannot stop the rest of the batch from being saved. If the
    embedder raises for the batch, or returns the wrong number of vectors (so they cannot
    be matched to articles), each article is embedded on its own instead, and an error
    for one article is logged and skipped too.

    Every skipped article has a failed attempt recorded; after MAX_EMBED_ATTEMPTS the
    store stops returning it as pending, so it cannot take a slot in every batch.
    """
    items = await store.pending_embeddings(embedder.version, limit)
    if not items:
        return EmbedResult()
    vectors: list[list[float] | None]
    try:
        vectors = list(await _embed(embedder, items))
    except Exception:
        log.exception(
            "embedding %d articles with %s failed; embedding one at a time",
            len(items), embedder.version,
        )  # fmt: skip
        vectors = []
    if len(vectors) != len(items):
        if vectors:
            log.error(
                "%s returned %d vectors for %d articles; embedding one at a time",
                embedder.version, len(vectors), len(items),
            )  # fmt: skip
        vectors = [await _embed_one(embedder, i) for i in items]
    good: list[tuple[str, list[float]]] = []
    failed: list[str] = []
    for i, v in zip(items, vectors, strict=True):
        if v is not None and _valid(v):
            good.append((i.id, v))
        else:
            failed.append(i.id)
            log.error(
                "skipping article %s: %s returned a bad vector (size %s, want %d)",
                i.id, embedder.version, None if v is None else len(v), DIMENSIONS,
            )  # fmt: skip
    if good:
        await store.save_embeddings(embedder.version, good)
    gave_up: list[str] = []
    if failed:
        gave_up = await store.record_embed_failures(failed, MAX_EMBED_ATTEMPTS)
        for id_ in gave_up:
            log.error(
                "giving up on article %s: %d failed embed attempts with %s",
                id_, MAX_EMBED_ATTEMPTS, embedder.version,
            )  # fmt: skip
    return EmbedResult(embedded=len(good), failed=len(failed), gave_up=len(gave_up))
