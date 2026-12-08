"""Embed step: one multilingual BGE-M3 vector per article, from its title and lead.

BGE-M3 maps Turkish, German and English coverage of the same event close together, so
the cluster step can group them. Vectors are L2-normalised (cosine distance in pgvector)
and stored with the model version that produced them; changing the model or its revision
re-embeds every article on later runs.
"""

import asyncio
import logging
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
        """Articles with no vector, or one from another model version."""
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


async def embed_pending(store: EmbedStore, embedder: Embedder, *, limit: int) -> int:
    """Embed up to `limit` pending articles; return how many were stored."""
    items = await store.pending_embeddings(embedder.version, limit)
    if not items:
        return 0
    # The model runs in a thread so the event loop (other jobs, health) stays responsive.
    vectors = await asyncio.to_thread(embedder.embed, [embed_input(i) for i in items])
    if len(vectors) != len(items) or any(len(v) != DIMENSIONS for v in vectors):
        raise ValueError(f"{embedder.version} returned vectors of the wrong count or size")
    await store.save_embeddings(
        embedder.version, [(i.id, v) for i, v in zip(items, vectors, strict=True)]
    )
    return len(items)
