"""Postgres storage for the fetch and extract steps (tables from packages/db).

- `sources`: feeds to poll (`feed_url`, `fetch_interval_minutes`, `summary_only`).
- `source_fetch_state`: one row per source, upserted after every fetch.
- `raw_items`: feed entries, unique on (source_id, guid), so refetches add nothing.
  `extracted_at` is set once the extract step has handled the item.
- `articles`: unique on canonical `url` and on `content_hash`, so duplicates collapse.
"""

from collections.abc import Sequence

from psycopg import AsyncConnection
from psycopg.rows import TupleRow
from psycopg_pool import AsyncConnectionPool

from worker.extract import Article
from worker.fetch import FetchState, FetchStatus, RawItem, Source

Pool = AsyncConnectionPool[AsyncConnection[TupleRow]]

_STATE_COLUMNS = (
    "etag, last_modified, last_fetched_at, next_fetch_at,"
    " last_status, last_http_status, last_error, consecutive_failures"
)
#: Qualified so they can be selected alongside raw_items, which shares column names.
_SOURCE_COLUMNS = (
    "sources.id::text, coalesce(sources.feed_url, ''), sources.country, sources.language,"
    " sources.fetch_interval_minutes, sources.summary_only"
)
_ARTICLE_COLUMNS = (
    "source_id::text, url, title, summary, text, language, country, published_at, content_hash"
)


def _source(row: TupleRow) -> Source:
    id_, url, country, language, minutes, summary_only = row
    return Source(
        id=id_,
        feed_url=url,
        country=country,
        language=language,
        interval_minutes=minutes,
        summary_only=summary_only,
    )


class PostgresFetchStore:
    def __init__(self, pool: Pool) -> None:
        self.pool = pool

    async def list_sources(self) -> list[Source]:
        """Every source with a feed URL."""
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                f"SELECT {_SOURCE_COLUMNS} FROM sources"
                " WHERE feed_url IS NOT NULL ORDER BY created_at, id"
            )
            rows = await cur.fetchall()
        return [_source(row) for row in rows]

    async def get_state(self, source_id: str) -> FetchState | None:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                f"SELECT {_STATE_COLUMNS} FROM source_fetch_state WHERE source_id = %s",
                (source_id,),
            )
            row = await cur.fetchone()
        if row is None:
            return None
        etag, last_modified, fetched, next_at, status, http_status, error, failures = row
        return FetchState(
            etag=etag,
            last_modified=last_modified,
            last_fetched_at=fetched,
            next_fetch_at=next_at,
            last_status=FetchStatus(status) if status else None,
            last_http_status=http_status,
            last_error=error,
            consecutive_failures=failures,
        )

    async def save_state(self, source_id: str, state: FetchState) -> None:
        async with self.pool.connection() as conn:
            await conn.execute(
                f"INSERT INTO source_fetch_state (source_id, {_STATE_COLUMNS})"
                " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)"
                " ON CONFLICT (source_id) DO UPDATE SET"
                " etag = EXCLUDED.etag, last_modified = EXCLUDED.last_modified,"
                " last_fetched_at = EXCLUDED.last_fetched_at,"
                " next_fetch_at = EXCLUDED.next_fetch_at, last_status = EXCLUDED.last_status,"
                " last_http_status = EXCLUDED.last_http_status,"
                " last_error = EXCLUDED.last_error,"
                " consecutive_failures = EXCLUDED.consecutive_failures",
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
                ),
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
                " (source_id, guid, url, title, summary, language, country, published_at)"
                " SELECT * FROM unnest("
                "%s::uuid[], %s::text[], %s::text[], %s::text[], %s::text[],"
                " %s::text[], %s::text[], %s::timestamptz[])"
                " ON CONFLICT (source_id, guid) DO NOTHING",
                [list(c) for c in columns],
            )
            return cur.rowcount

    async def pending_items(self, limit: int) -> list[tuple[RawItem, Source]]:
        """Up to `limit` items not yet extracted, oldest fetch first, with their source."""
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT r.guid, r.url, r.title, r.summary, r.language, r.country,"
                f" r.published_at, {_SOURCE_COLUMNS}"
                " FROM raw_items r JOIN sources ON sources.id = r.source_id"
                " WHERE r.extracted_at IS NULL ORDER BY r.fetched_at, r.id LIMIT %s",
                (limit,),
            )
            rows = await cur.fetchall()
        pending = []
        for row in rows:
            guid, url, title, summary, language, country, published_at = row[:7]
            source = _source(row[7:])
            item = RawItem(source.id, guid, url, title, summary, language, country, published_at)
            pending.append((item, source))
        return pending

    async def mark_extracted(self, item: RawItem) -> None:
        async with self.pool.connection() as conn:
            await conn.execute(
                "UPDATE raw_items SET extracted_at = now() WHERE source_id = %s AND guid = %s",
                (item.source_id, item.guid),
            )


class PostgresArticleStore:
    """`worker.extract.ArticleStore` on the `articles` table."""

    def __init__(self, pool: Pool) -> None:
        self.pool = pool

    async def add(self, article: Article) -> Article | None:
        """Insert `article`, or return the stored one with the same URL or content hash.

        Full text is dropped for summary-only sources here as well as in the extractor,
        so it can never reach the table.
        """
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "INSERT INTO articles (source_id, url, title, summary, text, language, country,"
                " published_at, content_hash)"
                " SELECT s.id, %s, %s, %s, CASE WHEN s.summary_only THEN NULL ELSE %s END,"
                " %s, %s, %s, %s FROM sources s WHERE s.id = %s"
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
