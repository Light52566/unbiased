"""Postgres storage for the fetch, extract and embed steps (tables from packages/db).

- `sources`: feeds to poll (`feed_url`, `fetch_interval_minutes`, `summary_only`,
  `article_path` for plain sitemaps).
- `source_fetch_state`: one row per source, upserted after every fetch.
  `skipped_sitemaps` is a jsonb list of `{"url", "reason"}` objects.
- `fetch_outcomes`: fetches per UTC day, source and `FetchStatus`, counted in the same
  transaction as the state upsert; the nightly prune keeps 90 days.
- `raw_items`: feed entries, unique on (source_id, guid), so refetches add nothing.
  `extracted_at` is set once the extract step has handled the item. A transient page
  failure bumps `extract_attempts` and sets `next_extract_at` instead. `categories` keeps
  the feed's categories for the off-topic filter (`worker.topics`).
- `articles`: unique on canonical `url` and on `content_hash`, so duplicates collapse.
  Text-less articles hash source + title + summary, so only full text dedupes across
  sources (docs/decisions/0001-article-dedupe.md).
  `embedding` (BGE-M3, cosine HNSW index) is stored with the `embedding_model` that made it.
  A failed embed bumps `embed_attempts`; at the limit `embed_failed_at` is set and the
  article is no longer pending. To retry (e.g. after fixing the embedder) clear it and
  reset `embed_attempts` to 0 together: `PostgresEmbedStore.retry_embeds`.
- `article_scores`: one row per article, axis and `scorer_version`. Rows are only
  inserted (`ON CONFLICT DO NOTHING`), so a new version never overwrites an old one.
- `article_score_attempts`: failed scoring attempts per article, axis and blend version,
  with `next_attempt_at` for the back-off. At SCORE_MAX_ATTEMPTS the pair is no longer
  pending; delete its row to retry it.
- `events` / `event_articles`: the cluster step keeps each event's `centroid` (mean member
  vector, with its `embedding_model`), `article_count`, `first_seen_at` and `last_seen_at`
  up to date. An article is in at most one event (unique index on `article_id`).
  The nightly merge moves an absorbed event's `event_articles` rows (with their
  original `similarity`) to the kept event and deletes the absorbed one.
- `llm_batches` / `llm_batch_items`: Batch API runs for custom sources and their requests,
  with the stored answers (`worker.batch_step`, #888).
- `worker_heartbeats`: when each scheduled job last finished (`worker.heartbeat`), read by
  the API's GET /health/worker.
- `article_topics`: an article's categories. The category step replaces only rows whose
  `assigned_by` names one of its own assigners.
"""

import json
from collections.abc import Collection, Mapping, Sequence
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta

from psycopg import AsyncConnection, errors
from psycopg.rows import TupleRow
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool

from worker.batch_step import BatchAnswer, BatchItem, BatchSpend
from worker.budget import add_source_usage, add_spend
from worker.categorise import (
    ASSIGNER_NAMES,
    BELOW_LLM,
    LLM_ASSIGNER,
    Assignment,
    CategoryItem,
)
from worker.category_classifier import LLM_SCORER_NAMES, CategoryCandidate
from worker.cluster import ClusterItem, EventMatch, updated_centroid
from worker.embed import EmbedItem
from worker.extract import Article, summary_hash
from worker.fetch import FetchState, FetchStatus, RawItem, SkippedSitemap, Source
from worker.merge import Merge, OpenEvent, article_entities, weighted_centroid
from worker.prior import PriorRating, SourceContext
from worker.score_step import PendingArticle
from worker.scoring import AXIS_IDS, AxisId, ScoreResult

Pool = AsyncConnectionPool[AsyncConnection[TupleRow]]

_STATE_COLUMNS = (
    "etag, last_modified, last_fetched_at, next_fetch_at,"
    " last_status, last_http_status, last_error, consecutive_failures, skipped_sitemaps"
)
#: Qualified so they can be selected alongside raw_items, which shares column names.
_SOURCE_COLUMNS = (
    "sources.id::text, coalesce(sources.feed_url, ''), sources.country, sources.language,"
    " sources.fetch_interval_minutes, sources.summary_only, sources.article_path"
)
_ARTICLE_COLUMNS = (
    "source_id::text, url, title, summary, text, language, country, published_at, content_hash,"
    " unscored_topic"
)
#: The same, qualified with the `a` alias for queries that join `sources`.
_ARTICLE_COLUMNS_A = ", ".join(f"a.{c.strip()}" for c in _ARTICLE_COLUMNS.split(","))


def _source(row: TupleRow) -> Source:
    id_, url, country, language, minutes, summary_only, article_path = row
    return Source(
        id=id_,
        feed_url=url,
        country=country,
        language=language,
        interval_minutes=minutes,
        summary_only=summary_only,
        article_path=article_path,
    )


class PostgresFetchStore:
    def __init__(self, pool: Pool) -> None:
        self.pool = pool

    async def list_sources(self) -> list[Source]:
        """Every active source (switched on the admin dashboard) with a feed URL.

        A source readers added is left out once no reader has it any more (`orphaned`).
        """
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                f"SELECT {_SOURCE_COLUMNS} FROM sources"
                " WHERE feed_url IS NOT NULL AND active"
                " AND (NOT orphaned OR is_curated OR in_free_plan IS TRUE)"
                " ORDER BY created_at, id"
            )
            rows = await cur.fetchall()
        return [_source(row) for row in rows]

    async def move_feed(self, source_id: str, old_url: str, new_url: str) -> bool:
        """Set `feed_url` to `new_url` unless another source already has it."""
        try:
            async with self.pool.connection() as conn:
                cur = await conn.execute(
                    "UPDATE sources SET feed_url = %s WHERE id = %s AND feed_url = %s"
                    " AND NOT EXISTS (SELECT 1 FROM sources WHERE feed_url = %s)",
                    (new_url, source_id, old_url, new_url),
                )
                return cur.rowcount == 1
        except errors.UniqueViolation:
            # Another source took the URL between the check and the update (#152 index).
            return False

    async def get_state(self, source_id: str) -> FetchState | None:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                f"SELECT {_STATE_COLUMNS} FROM source_fetch_state WHERE source_id = %s",
                (source_id,),
            )
            row = await cur.fetchone()
        if row is None:
            return None
        etag, last_modified, fetched, next_at, status, http_status, error, failures, skipped = row
        return FetchState(
            etag=etag,
            last_modified=last_modified,
            last_fetched_at=fetched,
            next_fetch_at=next_at,
            last_status=FetchStatus(status) if status else None,
            last_http_status=http_status,
            last_error=error,
            consecutive_failures=failures,
            skipped_sitemaps=tuple(SkippedSitemap(s["url"], s["reason"]) for s in skipped),
        )

    async def save_state(self, source_id: str, state: FetchState) -> None:
        """Upsert the source's state and, when it has a status, count that outcome in
        `fetch_outcomes` for the UTC day of `last_fetched_at` (today when unset), in one
        transaction."""
        async with self.pool.connection() as conn, conn.transaction():
            await conn.execute(
                f"INSERT INTO source_fetch_state (source_id, {_STATE_COLUMNS})"
                " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)"
                " ON CONFLICT (source_id) DO UPDATE SET"
                " etag = EXCLUDED.etag, last_modified = EXCLUDED.last_modified,"
                " last_fetched_at = EXCLUDED.last_fetched_at,"
                " next_fetch_at = EXCLUDED.next_fetch_at, last_status = EXCLUDED.last_status,"
                " last_http_status = EXCLUDED.last_http_status,"
                " last_error = EXCLUDED.last_error,"
                " consecutive_failures = EXCLUDED.consecutive_failures,"
                " skipped_sitemaps = EXCLUDED.skipped_sitemaps",
                (
                    source_id,
                    state.etag,
                    state.last_modified,
                    state.last_fetched_at,
                    state.next_fetch_at,
                    state.last_status.value if state.last_status else None,
                    state.last_http_status,
                    state.last_error,
                    state.consecutive_failures,
                    Jsonb([{"url": s.url, "reason": s.reason} for s in state.skipped_sitemaps]),
                ),
            )
            if state.last_status is None:
                return
            await conn.execute(
                "INSERT INTO fetch_outcomes AS o (day, source_id, status, count)"
                " VALUES ((coalesce(%s::timestamptz, now()) AT TIME ZONE 'UTC')::date,"
                " %s, %s, 1)"
                " ON CONFLICT (day, source_id, status) DO UPDATE SET count = o.count + 1",
                (state.last_fetched_at, source_id, state.last_status.value),
            )

    async def add_items(self, items: Sequence[RawItem]) -> int:
        """Store items not seen before (by source and guid); return how many were new."""
        if not items:
            return 0
        columns = list(
            zip(
                *(
                    (
                        i.source_id,
                        i.guid,
                        i.url,
                        i.title,
                        i.summary,
                        i.language,
                        i.country,
                        i.published_at,
                        # unnest needs rectangular arrays, so each item's categories
                        # travel as one JSON text and are unpacked per row.
                        json.dumps(list(i.categories)),
                    )
                    for i in items
                ),
                strict=True,
            )
        )
        # One statement for the whole feed; ON CONFLICT also absorbs repeated guids
        # within the same feed.
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "INSERT INTO raw_items"
                " (source_id, guid, url, title, summary, language, country, published_at,"
                " categories)"
                " SELECT s, g, u, t, m, l, c, p, ARRAY(SELECT jsonb_array_elements_text(k::jsonb))"
                " FROM unnest("
                "%s::uuid[], %s::text[], %s::text[], %s::text[], %s::text[],"
                " %s::text[], %s::text[], %s::timestamptz[], %s::text[])"
                " AS r(s, g, u, t, m, l, c, p, k)"
                " ON CONFLICT (source_id, guid) DO NOTHING",
                [list(c) for c in columns],
            )
            return cur.rowcount

    async def pending_items(
        self, limit: int, *, published_after: datetime | None = None
    ) -> list[tuple[RawItem, Source]]:
        """Up to `limit` items not yet extracted, with their source: one item from each
        source in turn (newest first within a source), so a large backlog from a few
        sources cannot hold back every other source (#345) and new stories do not wait
        behind old ones (#606). Items published before `published_after` are marked
        extracted without an article."""
        async with self.pool.connection() as conn:
            if published_after is not None:
                await conn.execute(
                    "UPDATE raw_items SET extracted_at = now()"
                    " WHERE extracted_at IS NULL AND published_at < %s",
                    (published_after,),
                )
            cur = await conn.execute(
                "SELECT r.guid, r.url, r.title, r.summary, r.language, r.country,"
                f" r.published_at, r.extract_attempts, r.categories, {_SOURCE_COLUMNS}"
                " FROM (SELECT *, row_number() OVER (PARTITION BY source_id"
                "   ORDER BY published_at DESC, fetched_at DESC, id) AS turn"
                "   FROM raw_items WHERE extracted_at IS NULL"
                "   AND (next_extract_at IS NULL OR next_extract_at <= now())) r"
                " JOIN sources ON sources.id = r.source_id"
                " ORDER BY r.turn, r.published_at DESC, r.fetched_at DESC, r.id LIMIT %s",
                (limit,),
            )
            rows = await cur.fetchall()
        pending = []
        for row in rows:
            source = _source(row[9:])
            item = replace(RawItem(source.id, *row[:8]), categories=tuple(row[8]))
            pending.append((item, source))
        return pending

    async def mark_extracted(self, item: RawItem) -> None:
        async with self.pool.connection() as conn:
            await conn.execute(
                "UPDATE raw_items SET extracted_at = now() WHERE source_id = %s AND guid = %s",
                (item.source_id, item.guid),
            )

    async def defer_extract(self, item: RawItem, delay: timedelta) -> None:
        async with self.pool.connection() as conn:
            await conn.execute(
                "UPDATE raw_items SET extract_attempts = extract_attempts + 1,"
                " next_extract_at = now() + %s WHERE source_id = %s AND guid = %s",
                (delay, item.source_id, item.guid),
            )


class PostgresArticleStore:
    """`worker.extract.ArticleStore` on the `articles` table."""

    def __init__(self, pool: Pool) -> None:
        self.pool = pool

    async def add(self, article: Article) -> Article | None:
        """Insert `article`, or return the stored one with the same URL or content hash.

        Full text is dropped for summary-only sources here as well as in the extractor,
        so it can never reach the table. With text, a text-less article from the same
        source for the same page is upgraded in place (see `ArticleStore.add`).
        """
        async with self.pool.connection() as conn:
            if article.text is not None:
                upgraded = await self._upgrade(conn, article)
                if upgraded:
                    return upgraded
            cur = await conn.execute(
                "INSERT INTO articles (source_id, url, title, summary, text, language, country,"
                " published_at, content_hash, unscored_topic)"
                " SELECT s.id, %s, %s, %s, CASE WHEN s.summary_only THEN NULL ELSE %s END,"
                " %s, %s, %s, %s, %s FROM sources s WHERE s.id = %s"
                " ON CONFLICT DO NOTHING RETURNING id",
                (
                    article.url,
                    article.title,
                    article.summary,
                    article.text,
                    article.language,
                    article.country,
                    article.published_at,
                    article.content_hash,
                    article.unscored_topic,
                    article.source_id,
                ),
            )
            if await cur.fetchone():
                return None
            # Prefer the URL match: it is the same page, not just the same story.
            cur = await conn.execute(
                f"SELECT {_ARTICLE_COLUMNS} FROM articles"
                " WHERE url = %s OR content_hash = %s ORDER BY url = %s DESC LIMIT 1",
                (article.url, article.content_hash, article.url),
            )
            row = await cur.fetchone()
        if row is None:
            raise LookupError(f"source {article.source_id} does not exist")
        return Article(*row)

    async def _upgrade(self, conn: AsyncConnection[TupleRow], article: Article) -> Article | None:
        """Give `article`'s text to its source's stored text-less copy, if there is one."""
        try:
            async with conn.transaction():
                cur = await conn.execute(
                    "UPDATE articles a SET text = %s, content_hash = %s, language = %s"
                    " FROM sources s WHERE s.id = a.source_id AND NOT s.summary_only"
                    " AND a.id = (SELECT id FROM articles"
                    "  WHERE source_id = %s AND text IS NULL AND (url = %s OR content_hash = %s)"
                    "  ORDER BY url = %s DESC LIMIT 1)"
                    f" RETURNING {_ARTICLE_COLUMNS_A}",
                    (
                        article.text,
                        article.content_hash,
                        article.language,
                        article.source_id,
                        article.url,
                        summary_hash(article),
                        article.url,
                    ),
                )
                row = await cur.fetchone()
        except errors.UniqueViolation:
            # Another article already has this text: it is the duplicate, not this one.
            return None
        return Article(*row) if row else None


def _vector(values: Sequence[float]) -> str:
    """pgvector text literal, e.g. '[0.1,0.2]'."""
    return "[" + ",".join(repr(float(v)) for v in values) + "]"


class PostgresEmbedStore:
    """`worker.embed.EmbedStore` on `articles.embedding` and `articles.embedding_model`."""

    def __init__(self, pool: Pool) -> None:
        self.pool = pool

    async def pending_embeddings(self, model_version: str, limit: int) -> list[EmbedItem]:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT id::text, title, summary, text FROM articles"
                " WHERE (embedding IS NULL OR embedding_model IS DISTINCT FROM %s)"
                " AND embed_failed_at IS NULL"
                " ORDER BY fetched_at, id LIMIT %s",
                (model_version, limit),
            )
            rows = await cur.fetchall()
        return [EmbedItem(*row) for row in rows]

    async def save_embeddings(
        self, model_version: str, vectors: Sequence[tuple[str, list[float]]]
    ) -> None:
        async with self.pool.connection() as conn, conn.cursor() as cur:
            await cur.executemany(
                "UPDATE articles SET embedding = %s::vector, embedding_model = %s,"
                " embed_attempts = 0 WHERE id = %s",
                [(_vector(v), model_version, id_) for id_, v in vectors],
            )

    async def record_embed_failures(self, ids: Sequence[str], max_attempts: int) -> list[str]:
        """Bump `embed_attempts`; set `embed_failed_at` on those reaching `max_attempts`."""
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "UPDATE articles SET embed_attempts = embed_attempts + 1,"
                " embed_failed_at = CASE WHEN embed_attempts + 1 >= %s THEN now() END"
                " WHERE id = ANY(%s::uuid[]) AND embed_failed_at IS NULL"
                " RETURNING id::text, embed_failed_at IS NOT NULL",
                (max_attempts, list(ids)),
            )
            rows = await cur.fetchall()
        return sorted(id_ for id_, gave_up in rows if gave_up)

    async def retry_embeds(self, ids: Sequence[str]) -> int:
        """Make given-up articles pending again with a full set of attempts.

        Clears `embed_failed_at` and resets `embed_attempts` together: clearing only the
        marker would leave the count at the limit, so one more failure gives up again.
        Returns how many articles were given up on and are now pending.
        """
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "UPDATE articles SET embed_failed_at = NULL, embed_attempts = 0"
                " WHERE id = ANY(%s::uuid[]) AND embed_failed_at IS NOT NULL",
                (list(ids),),
            )
            return cur.rowcount

    async def similar_articles(self, article_id: str, limit: int = 10) -> list[tuple[str, float]]:
        """Nearest articles to `article_id` by cosine similarity, most similar first.

        Only vectors from the same model version are compared: other versions live in a
        different vector space. Returns (article id, similarity) pairs.
        """
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "WITH target AS ("
                " SELECT id, embedding, embedding_model FROM articles"
                " WHERE id = %s AND embedding IS NOT NULL)"
                " SELECT a.id::text, 1 - (a.embedding <=> target.embedding)"
                " FROM articles a, target"
                " WHERE a.id <> target.id AND a.embedding_model = target.embedding_model"
                " ORDER BY a.embedding <=> target.embedding LIMIT %s",
                (article_id, limit),
            )
            rows = await cur.fetchall()
        return [(id_, float(similarity)) for id_, similarity in rows]


def _parse_vector(text: str) -> list[float]:
    """A pgvector text value ('[0.1,0.2]') as floats."""
    return [float(x) for x in text.strip("[]").split(",")]


class PostgresClusterStore:
    """`worker.cluster.ClusterStore` on `events` and `event_articles`."""

    def __init__(self, pool: Pool) -> None:
        self.pool = pool

    async def pending_clusters(
        self, model_version: str, limit: int, *, published_since: datetime | None = None
    ) -> list[ClusterItem]:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT a.id::text, a.published_at, a.embedding::text FROM articles a"
                " WHERE a.embedding IS NOT NULL AND a.embedding_model = %s"
                " AND (%s::timestamptz IS NULL OR a.published_at >= %s)"
                " AND NOT EXISTS (SELECT 1 FROM event_articles ea WHERE ea.article_id = a.id)"
                " ORDER BY a.published_at, a.id LIMIT %s",
                (model_version, published_since, published_since, limit),
            )
            rows = await cur.fetchall()
        return [ClusterItem(id_, at, _parse_vector(v)) for id_, at, v in rows]

    async def nearest_event(
        self, vector: Sequence[float], model_version: str, *, since: datetime, until: datetime
    ) -> EventMatch | None:
        literal = _vector(vector)
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT id::text, 1 - (centroid <=> %s::vector) FROM events"
                " WHERE centroid IS NOT NULL AND embedding_model = %s"
                " AND last_seen_at >= %s AND first_seen_at <= %s"
                " ORDER BY centroid <=> %s::vector, id LIMIT 1",
                (literal, model_version, since, until, literal),
            )
            row = await cur.fetchone()
        return None if row is None else EventMatch(row[0], float(row[1]))

    async def attach(self, item: ClusterItem, match: EventMatch) -> bool:
        async with self.pool.connection() as conn, conn.transaction():
            # Lock the event so concurrent attaches cannot lose a centroid update.
            cur = await conn.execute(
                "SELECT centroid::text, article_count FROM events WHERE id = %s FOR UPDATE",
                (match.event_id,),
            )
            row = await cur.fetchone()
            if row is None or row[0] is None:
                return False
            cur = await conn.execute(
                "INSERT INTO event_articles (event_id, article_id, similarity)"
                " VALUES (%s, %s, %s) ON CONFLICT DO NOTHING",
                (match.event_id, item.id, match.similarity),
            )
            if cur.rowcount == 0:
                return False
            centroid = updated_centroid(_parse_vector(row[0]), row[1], item.vector)
            await conn.execute(
                "UPDATE events SET centroid = %s::vector, article_count = article_count + 1,"
                " first_seen_at = LEAST(first_seen_at, %s),"
                " last_seen_at = GREATEST(last_seen_at, %s) WHERE id = %s",
                (_vector(centroid), item.published_at, item.published_at, match.event_id),
            )
        return True

    async def open_event(self, item: ClusterItem, model_version: str) -> bool:
        async with self.pool.connection() as conn:
            try:
                async with conn.transaction():
                    cur = await conn.execute(
                        "INSERT INTO events (first_seen_at, last_seen_at, centroid,"
                        " embedding_model, article_count)"
                        " VALUES (%s, %s, %s::vector, %s, 1) RETURNING id",
                        (item.published_at, item.published_at, _vector(item.vector),
                         model_version),
                    )  # fmt: skip
                    row = await cur.fetchone()
                    assert row is not None
                    # The similarity of the first article to its own centroid is 1.
                    await conn.execute(
                        "INSERT INTO event_articles (event_id, article_id, similarity)"
                        " VALUES (%s, %s, 1)",
                        (row[0], item.id),
                    )
            except errors.UniqueViolation:
                # Another run put the article in an event first; the new event is
                # rolled back with it.
                return False
        return True


class PostgresCategoryStore:
    """`worker.categorise.CategoryStore` on `article_topics`."""

    def __init__(self, pool: Pool) -> None:
        self.pool = pool

    async def articles_since(self, since: datetime | None) -> list[CategoryItem]:
        # An article's URL may be the page's canonical one, not the feed's, so its feed item
        # is found by URL or title among the source's items with the same time.
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT a.id::text, a.url, e.event_id::text,"
                " coalesce((SELECT r.categories FROM raw_items r"
                "  WHERE r.source_id = a.source_id AND r.published_at = a.published_at"
                "  AND (r.url = a.url OR r.title = a.title)"
                "  ORDER BY r.url = a.url DESC, r.id LIMIT 1), '{}'),"
                " coalesce((SELECT jsonb_agg(jsonb_build_array("
                "   t.topic_id, t.assigned_by, round(t.confidence::numeric, 3)))"
                "  FROM article_topics t WHERE t.article_id = a.id"
                "  AND split_part(t.assigned_by, '@', 1) = ANY(%s)), '[]'),"
                " ARRAY(SELECT t.topic_id FROM article_topics t WHERE t.article_id = a.id"
                "  AND split_part(t.assigned_by, '@', 1) <> ALL(%s)"
                "  ORDER BY t.confidence DESC NULLS LAST, t.topic_id)"
                " FROM articles a LEFT JOIN event_articles e ON e.article_id = a.id"
                " WHERE %s::timestamptz IS NULL OR a.published_at >= %s"
                " ORDER BY a.published_at, a.id",
                (list(ASSIGNER_NAMES), list(ASSIGNER_NAMES), since, since),
            )
            rows = await cur.fetchall()
        return [
            CategoryItem(
                id_,
                url,
                tuple(tags),
                event,
                frozenset(Assignment(*t) for t in current),
                tuple(others),
            )
            for id_, url, event, tags, current, others in rows
        ]

    async def mark_unscored(self, topic_ids: Sequence[str]) -> int:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "UPDATE articles a SET unscored_topic = t.topic_id FROM article_topics t"
                " WHERE t.article_id = a.id AND t.topic_id = ANY(%s)"
                " AND a.unscored_topic IS NULL",
                (list(topic_ids),),
            )
            return max(cur.rowcount, 0)

    async def replace_categories(self, changes: Mapping[str, Sequence[Assignment]]) -> None:
        async with self.pool.connection() as conn, conn.transaction(), conn.cursor() as cur:
            await cur.execute(
                "DELETE FROM article_topics WHERE article_id = ANY(%s::uuid[])"
                " AND split_part(assigned_by, '@', 1) = ANY(%s)",
                (list(changes), list(ASSIGNER_NAMES)),
            )
            # A category another assigner just wrote wins; an article pruned meanwhile is skipped.
            await cur.executemany(
                "INSERT INTO article_topics (article_id, topic_id, assigned_by, confidence)"
                " SELECT a.id, %s, %s, %s FROM articles a WHERE a.id = %s"
                " ON CONFLICT (article_id, topic_id) DO NOTHING",
                [
                    (a.topic_id, a.assigned_by, a.confidence, id_)
                    for id_, assignments in changes.items()
                    for a in assignments
                ],
            )


class PostgresClassifierCategoryStore:
    """`worker.category_classifier.ClassifierCategoryStore` on `article_topics` (#850)."""

    def __init__(self, pool: Pool) -> None:
        self.pool = pool

    async def classifier_candidates(
        self, *, since: datetime, fetched_before: datetime, skip: Collection[str], limit: int
    ) -> list[CategoryCandidate]:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT a.id::text, a.title, a.summary, a.language FROM articles a"
                " WHERE a.published_at >= %s AND a.fetched_at < %s"
                " AND NOT (a.id::text = ANY(%s))"
                " AND NOT EXISTS (SELECT 1 FROM article_topics t WHERE t.article_id = a.id"
                "  AND split_part(t.assigned_by, '@', 1) <> 'topic-event')"
                # An LLM call categorises the stories it scores.
                " AND NOT EXISTS (SELECT 1 FROM article_scores s WHERE s.article_id = a.id"
                "  AND split_part(s.scorer_version, '@', 1) = ANY(%s))"
                " ORDER BY a.published_at DESC, a.id LIMIT %s",
                (since, fetched_before, list(skip), list(LLM_SCORER_NAMES), limit),
            )
            rows = await cur.fetchall()
        return [CategoryCandidate(*row) for row in rows]

    async def add_classifier_categories(self, rows: Mapping[str, Sequence[Assignment]]) -> None:
        async with self.pool.connection() as conn, conn.cursor() as cur:
            # Replaces an event row of the same category (the category step drops the
            # others next run); keeps any other assigner's row. Unknown topic ids are skipped.
            await cur.executemany(
                "INSERT INTO article_topics (article_id, topic_id, assigned_by, confidence)"
                " SELECT a.id, t.id, %s, %s FROM articles a JOIN topics t ON t.id = %s"
                " WHERE a.id = %s"
                " ON CONFLICT (article_id, topic_id) DO UPDATE SET"
                " assigned_by = EXCLUDED.assigned_by, confidence = EXCLUDED.confidence"
                " WHERE split_part(article_topics.assigned_by, '@', 1) = 'topic-event'",
                [
                    (a.assigned_by, a.confidence, a.topic_id, id_)
                    for id_, assignments in rows.items()
                    for a in assignments
                ],
            )


class PostgresMergeStore:
    """`worker.merge.MergeStore` on `events` and `event_articles`."""

    def __init__(self, pool: Pool) -> None:
        self.pool = pool

    async def open_events(self, model_version: str, *, since: datetime) -> list[OpenEvent]:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT e.id::text, e.centroid::text, e.article_count,"
                " array_agg(a.title ORDER BY a.id), array_agg(a.summary ORDER BY a.id)"
                " FROM events e JOIN event_articles ea ON ea.event_id = e.id"
                " JOIN articles a ON a.id = ea.article_id"
                " WHERE e.centroid IS NOT NULL AND e.embedding_model = %s"
                " AND e.last_seen_at >= %s GROUP BY e.id ORDER BY e.id",
                (model_version, since),
            )
            rows = await cur.fetchall()
        return [
            OpenEvent(
                id_,
                _parse_vector(centroid),
                count,
                frozenset().union(
                    *(article_entities(t, s) for t, s in zip(titles, summaries, strict=True))
                ),
            )
            for id_, centroid, count, titles, summaries in rows
        ]

    async def merge(self, merge: Merge) -> int:
        ids = [merge.keep, *merge.absorb]
        async with self.pool.connection() as conn, conn.transaction():
            # Lock every event in the merge (in id order, so runs cannot deadlock) so a
            # concurrent attach cannot lose a centroid update.
            cur = await conn.execute(
                "SELECT id::text, centroid::text, article_count, first_seen_at, last_seen_at"
                " FROM events WHERE id = ANY(%s::uuid[]) AND centroid IS NOT NULL"
                " ORDER BY id FOR UPDATE",
                (ids,),
            )
            rows = {row[0]: row for row in await cur.fetchall()}
            if merge.keep not in rows:
                return 0
            gone = [id_ for id_ in merge.absorb if id_ in rows]
            if not gone:
                return 0
            parts = [(_parse_vector(rows[i][1]), rows[i][2]) for i in [merge.keep, *gone]]
            await conn.execute(
                "UPDATE event_articles SET event_id = %s WHERE event_id = ANY(%s::uuid[])",
                (merge.keep, gone),
            )
            await conn.execute(
                "UPDATE events SET centroid = %s::vector, article_count = %s,"
                " first_seen_at = %s, last_seen_at = %s WHERE id = %s",
                (
                    _vector(weighted_centroid(parts)),
                    sum(n for _, n in parts),
                    min(rows[i][3] for i in [merge.keep, *gone]),
                    max(rows[i][4] for i in [merge.keep, *gone]),
                    merge.keep,
                ),
            )
            # Links to absorbed events resolve to `keep`: earlier redirects into them are
            # repointed first (so chains stay one hop), before the delete cascades them away.
            await conn.execute(
                "UPDATE event_redirects SET to_event_id = %s WHERE to_event_id = ANY(%s::uuid[])",
                (merge.keep, gone),
            )
            await conn.execute(
                "INSERT INTO event_redirects (from_event_id, to_event_id)"
                " SELECT unnest(%s::uuid[]), %s"
                " ON CONFLICT (from_event_id) DO UPDATE SET to_event_id = EXCLUDED.to_event_id,"
                " merged_at = EXCLUDED.merged_at",
                (gone, merge.keep),
            )
            await conn.execute("DELETE FROM events WHERE id = ANY(%s::uuid[])", (gone,))
        return len(gone)


class PostgresHeartbeatStore:
    """`worker.heartbeat.HeartbeatStore` on `worker_heartbeats`."""

    def __init__(self, pool: Pool) -> None:
        self.pool = pool

    async def beat(self, job: str) -> None:
        async with self.pool.connection() as conn:
            await conn.execute(
                "INSERT INTO worker_heartbeats (job, finished_at) VALUES (%s, now())"
                " ON CONFLICT (job) DO UPDATE SET finished_at = EXCLUDED.finished_at",
                (job,),
            )


class PostgresPruneStore:
    """`worker.prune.PruneStore` on `events`, `fetch_outcomes`, `client_activity`,
    `snippets`, `feedback` and `usage_events`."""

    def __init__(self, pool: Pool) -> None:
        self.pool = pool

    async def delete_events_last_seen_before(self, cutoff: datetime) -> int:
        async with self.pool.connection() as conn:
            # `event_articles` and `event_redirects` (to_event_id) cascade on delete;
            # the articles themselves stay.
            cur = await conn.execute("DELETE FROM events WHERE last_seen_at < %s", (cutoff,))
            return max(cur.rowcount, 0)

    async def delete_fetch_outcomes_before(self, day: date) -> int:
        async with self.pool.connection() as conn:
            cur = await conn.execute("DELETE FROM fetch_outcomes WHERE day < %s", (day,))
            return max(cur.rowcount, 0)

    async def delete_client_activity_before(self, day: date) -> int:
        async with self.pool.connection() as conn:
            cur = await conn.execute("DELETE FROM client_activity WHERE day < %s", (day,))
            return max(cur.rowcount, 0)

    async def delete_snippets_created_before(self, cutoff: datetime) -> int:
        async with self.pool.connection() as conn:
            cur = await conn.execute("DELETE FROM snippets WHERE created_at < %s", (cutoff,))
            return max(cur.rowcount, 0)

    async def delete_usage_events_before(self, day: date) -> int:
        async with self.pool.connection() as conn:
            cur = await conn.execute("DELETE FROM usage_events WHERE day < %s", (day,))
            return max(cur.rowcount, 0)

    async def delete_anonymous_feedback_created_before(self, cutoff: datetime) -> int:
        async with self.pool.connection() as conn:
            # Signed-in feedback (user_id set) stays until the account is deleted.
            cur = await conn.execute(
                "DELETE FROM feedback WHERE user_id IS NULL AND created_at < %s", (cutoff,)
            )
            return max(cur.rowcount, 0)


def _rating(entry: object) -> PriorRating | None:
    if not isinstance(entry, dict) or not entry.get("rater") or not entry.get("label"):
        return None
    axis = entry.get("axis")
    return PriorRating(entry["rater"], entry["label"], axis if axis in AXIS_IDS else None)


async def count_score_failures(
    conn: AsyncConnection[TupleRow],
    failures: Sequence[tuple[str, AxisId, str]],
    *,
    now: datetime,
    delay: timedelta,
) -> None:
    """`ScoreStore.record_score_failures` on `conn`, so a batch can count its errored
    requests in the transaction that ends it (#908)."""
    if not failures:
        return
    ids, axes, versions = (list(c) for c in zip(*failures, strict=True))
    await conn.execute(
        "INSERT INTO article_score_attempts AS t (article_id, axis_id, scorer_version,"
        " attempts, last_attempt_at, next_attempt_at)"
        " SELECT f.article_id, f.axis_id, f.scorer_version, 1, %s, %s + %s"
        " FROM unnest(%s::uuid[], %s::text[], %s::text[])"
        "  AS f(article_id, axis_id, scorer_version)"
        " ON CONFLICT (article_id, axis_id, scorer_version) DO UPDATE SET"
        " attempts = t.attempts + 1, last_attempt_at = EXCLUDED.last_attempt_at,"
        " next_attempt_at = EXCLUDED.last_attempt_at + %s * power(2, t.attempts)",
        (now, now, delay, ids, axes, versions, delay),
    )


class PostgresScoreStore:
    """`worker.score_step.ScoreStore` on `article_scores` (insert only, never update)."""

    def __init__(self, pool: Pool) -> None:
        self.pool = pool

    async def pending_scores(
        self,
        blend_versions: Mapping[AxisId, str],
        *,
        fetched_after: datetime,
        now: datetime,
        max_attempts: int,
        limit: int,
        curated_only: bool = False,
        custom_cap: int | None = None,
        batched: Sequence[str] | None = None,
        to_batch: str | None = None,
    ) -> list[PendingArticle]:
        axes, versions = zip(*blend_versions.items(), strict=True)
        batched_versions = list(batched) if batched else None
        day = now.astimezone(UTC).date()
        async with self.pool.connection() as conn:
            # `waiting`: an article of a custom source without a scoring place yet. Those
            # are ranked per source, newest first, and kept only up to the places the
            # source has left today (#314). An article that took its place on an earlier
            # day but is still unscored (failures, retries) is not `waiting`: on purpose,
            # its retries do not count against today's cap or any later day's.
            cur = await conn.execute(
                "WITH c AS (SELECT a.id, a.title, a.summary, a.text, a.language, a.country,"
                " s.country AS s_country, s.language AS s_language, s.kind, s.prior_ratings,"
                " m.axes, s.is_curated, a.source_id, a.published_at, a.fetched_at,"
                " NOT s.is_curated AND a.score_day IS NULL AS waiting"
                " FROM articles a JOIN sources s ON s.id = a.source_id,"
                " LATERAL (SELECT array_agg(v.axis ORDER BY v.ord) AS axes"
                "  FROM unnest(%s::text[], %s::text[]) WITH ORDINALITY v(axis, version, ord)"
                "  WHERE NOT EXISTS (SELECT 1 FROM article_scores x WHERE x.article_id = a.id"
                "   AND x.axis_id = v.axis AND x.scorer_version = v.version)"
                "  AND NOT EXISTS (SELECT 1 FROM article_score_attempts t"
                "   WHERE t.article_id = a.id AND t.axis_id = v.axis"
                "   AND t.scorer_version = v.version"
                "   AND (t.attempts >= %s OR t.next_attempt_at > %s))"
                "  AND (%s::text IS NULL OR NOT EXISTS (SELECT 1 FROM llm_batch_items i"
                "   WHERE i.article_id = a.id AND i.axis_id = v.axis"
                "   AND i.scorer_version = %s AND i.state <> 'failed'))) m"
                " WHERE a.fetched_at > %s AND m.axes IS NOT NULL AND a.unscored_topic IS NULL"
                " AND (s.is_curated OR NOT %s) AND (%s::text IS NULL OR NOT s.is_curated)"
                " AND (s.is_curated OR %s::text[] IS NULL OR EXISTS (SELECT 1"
                "  FROM llm_batch_items i WHERE i.article_id = a.id"
                "  AND i.scorer_version = ANY(%s::text[]) AND i.state = 'answered'))),"
                " r AS (SELECT c.*, row_number() OVER (PARTITION BY c.source_id, c.waiting"
                "  ORDER BY c.published_at DESC, c.fetched_at DESC, c.id) AS rn FROM c)"
                " SELECT r.id::text, r.title, r.summary, r.text, r.language, r.country,"
                " r.s_country, r.s_language, r.kind, r.prior_ratings, r.axes, r.is_curated,"
                " r.source_id::text FROM r"
                " WHERE NOT r.waiting OR %s::int IS NULL OR r.rn <= %s::int"
                "  - (SELECT count(*) FROM articles b"
                "     WHERE b.source_id = r.source_id AND b.score_day = %s)"
                " ORDER BY r.published_at DESC, r.fetched_at DESC, r.id LIMIT %s",
                (list(axes), list(versions), max_attempts, now, to_batch, to_batch,
                 fetched_after, curated_only, to_batch, batched_versions, batched_versions,
                 custom_cap, custom_cap, day, limit),
            )  # fmt: skip
            rows = await cur.fetchall()
        pending = []
        for row in rows:
            id_, title, summary, text, language, country, *src, ratings, missing = row[:11]
            curated, source_id = row[11:]
            s_country, s_language, kind = src
            source = SourceContext(
                country=s_country,
                language=s_language,
                kind=kind,
                prior_ratings=tuple(r for e in ratings if (r := _rating(e)) is not None),
            )
            pending.append(
                PendingArticle(
                    id_,
                    title,
                    summary,
                    text,
                    language,
                    country,
                    source,
                    tuple(missing),
                    curated,
                    source_id,
                )
            )
        return pending

    async def take_score_places(self, article_ids: Sequence[str], *, day: date) -> None:
        if not article_ids:
            return
        async with self.pool.connection() as conn:
            await conn.execute(
                "UPDATE articles SET score_day = %s WHERE id = ANY(%s::uuid[])"
                " AND score_day IS NULL",
                (day, list(article_ids)),
            )

    async def record_score_failures(
        self, failures: Sequence[tuple[str, AxisId, str]], *, now: datetime, delay: timedelta
    ) -> None:
        if not failures:
            return
        async with self.pool.connection() as conn:
            await count_score_failures(conn, failures, now=now, delay=delay)

    async def save_scores(self, article_id: str, results: Sequence[ScoreResult]) -> int:
        rows = [
            (
                article_id,
                r.axis,
                r.scorer_version,
                r.score,
                r.confidence,
                Jsonb([{"start": e.start, "end": e.end, "quote": e.quote} for e in r.evidence]),
                r.calibrated,
                r.disagreement,
                r.basis,
            )
            for r in results
        ]
        async with self.pool.connection() as conn, conn.cursor() as cur:
            await cur.executemany(
                "INSERT INTO article_scores (article_id, axis_id, scorer_version, value,"
                " confidence, evidence, calibrated, disagreement, basis)"
                " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)"
                " ON CONFLICT (article_id, axis_id, scorer_version) DO NOTHING",
                rows,
            )
            return max(cur.rowcount, 0)

    async def save_categories(self, article_id: str, topic_ids: Sequence[str]) -> None:
        async with self.pool.connection() as conn, conn.transaction():
            cur = await conn.execute(
                "SELECT 1 FROM article_topics WHERE article_id = %s"
                " AND split_part(assigned_by, '@', 1) <> ALL(%s) LIMIT 1",
                (article_id, list(BELOW_LLM)),
            )
            if await cur.fetchone():
                return
            await conn.execute("DELETE FROM article_topics WHERE article_id = %s", (article_id,))
            await conn.execute(
                "INSERT INTO article_topics (article_id, topic_id, assigned_by)"
                " SELECT %s, id, %s FROM topics WHERE id = ANY(%s)"
                " ON CONFLICT (article_id, topic_id) DO NOTHING",
                (article_id, LLM_ASSIGNER, list(topic_ids)),
            )


class PostgresBatchStore(PostgresScoreStore):
    """`worker.batch_step.BatchStore` on `llm_batches` and `llm_batch_items` (#888)."""

    async def last_submitted_at(self, model: str) -> datetime | None:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT max(submitted_at) FROM llm_batches WHERE model = %s", (model,)
            )
            row = await cur.fetchone()
        return row[0] if row else None

    async def stale_batches(self, model: str, *, before: datetime) -> list[tuple[str, datetime]]:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT id::text, submitted_at FROM llm_batches WHERE model = %s"
                " AND status = 'submitting' AND submitted_at < %s ORDER BY submitted_at",
                (model, before),
            )
            return [(r[0], r[1]) for r in await cur.fetchall()]

    async def open_batches(self, model: str) -> list[tuple[str, str]]:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT id::text, provider_id FROM llm_batches"
                " WHERE model = %s AND status = 'in_progress' ORDER BY submitted_at",
                (model,),
            )
            return [(r[0], r[1]) for r in await cur.fetchall()]

    async def claim(
        self, model: str, items: Sequence[BatchItem], *, now: datetime
    ) -> tuple[str, list[BatchItem]]:
        async with self.pool.connection() as conn, conn.transaction():
            cur = await conn.execute(
                "INSERT INTO llm_batches (model, submitted_at) VALUES (%s, %s) RETURNING id::text",
                (model, now),
            )
            row = await cur.fetchone()
            assert row is not None
            batch_id: str = row[0]
            cur = await conn.execute(
                "INSERT INTO llm_batch_items (batch_id, custom_id, article_id, axis_id,"
                " scorer_version, source_id, cache_key)"
                " SELECT %s::uuid, * FROM unnest(%s::text[], %s::uuid[], %s::text[], %s::text[],"
                "  %s::uuid[], %s::text[])"
                " ON CONFLICT (article_id, axis_id, scorer_version) WHERE state <> 'failed'"
                " DO NOTHING RETURNING custom_id",
                (batch_id, [i.custom_id for i in items], [i.article_id for i in items],
                 [i.axis for i in items], [i.scorer_version for i in items],
                 [i.source_id for i in items], [i.cache_key for i in items]),
            )  # fmt: skip
            taken = {r[0] for r in await cur.fetchall()}
        return batch_id, [i for i in items if i.custom_id in taken]

    async def submitted(self, batch_id: str, provider_id: str) -> None:
        async with self.pool.connection() as conn:
            await conn.execute(
                "UPDATE llm_batches SET provider_id = %s, status = 'in_progress' WHERE id = %s",
                (provider_id, batch_id),
            )

    async def release(self, batch_id: str) -> None:
        async with self.pool.connection() as conn:
            await conn.execute(
                "DELETE FROM llm_batches WHERE id = %s AND status = 'submitting'", (batch_id,)
            )

    async def batch_items(self, batch_id: str) -> list[BatchItem]:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT custom_id, article_id::text, axis_id, scorer_version, cache_key,"
                " source_id::text FROM llm_batch_items WHERE batch_id = %s",
                (batch_id,),
            )
            return [BatchItem(*r) for r in await cur.fetchall()]

    async def finish(
        self,
        batch_id: str,
        answers: Sequence[BatchAnswer],
        spend: BatchSpend,
        errored: Sequence[tuple[str, AxisId, str]] = (),
        *,
        now: datetime,
        delay: timedelta,
    ) -> bool:
        day = now.astimezone(UTC).date()
        async with self.pool.connection() as conn, conn.transaction():
            cur = await conn.execute(
                "UPDATE llm_batches SET status = 'ended', ended_at = now()"
                " WHERE id = %s AND status = 'in_progress' RETURNING id",
                (batch_id,),
            )
            if await cur.fetchone() is None:
                return False
            await conn.execute(
                "UPDATE llm_batch_items i SET state = 'answered', answer = a.answer"
                " FROM unnest(%s::text[], %s::text[]) AS a(custom_id, answer)"
                " WHERE i.batch_id = %s AND i.custom_id = a.custom_id",
                ([a.custom_id for a in answers], [a.text for a in answers], batch_id),
            )
            await conn.execute(
                "UPDATE llm_batch_items SET state = 'failed'"
                " WHERE batch_id = %s AND state = 'submitted'",
                (batch_id,),
            )
            await count_score_failures(conn, errored, now=now, delay=delay)
            if answers:
                await add_spend(conn, day, spend.usd, spend.usage)
                for source_id, (tokens_in, tokens_out, usd) in spend.by_source.items():
                    await add_source_usage(conn, day, source_id, tokens_in, tokens_out, usd)
        return True

    async def batch_answer(self, cache_key: str) -> str | None:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT answer FROM llm_batch_items WHERE cache_key = %s AND state = 'answered'"
                " LIMIT 1",
                (cache_key,),
            )
            row = await cur.fetchone()
        return row[0] if row else None
