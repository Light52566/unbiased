"""Postgres storage for the fetch step (tables from packages/db, migration 0002).

- `sources`: feeds to poll (`feed_url`, `fetch_interval_minutes`).
- `source_fetch_state`: one row per source, upserted after every fetch.
- `raw_items`: feed entries, unique on (source_id, guid), so refetches add nothing.
"""

from collections.abc import Sequence

from psycopg import AsyncConnection
from psycopg.rows import TupleRow
from psycopg_pool import AsyncConnectionPool

from worker.fetch import FetchState, FetchStatus, RawItem, Source

Pool = AsyncConnectionPool[AsyncConnection[TupleRow]]

_STATE_COLUMNS = (
    "etag, last_modified, last_fetched_at, next_fetch_at,"
    " last_status, last_http_status, last_error, consecutive_failures"
)


class PostgresFetchStore:
    def __init__(self, pool: Pool) -> None:
        self.pool = pool

    async def list_sources(self) -> list[Source]:
        """Every source with a feed URL."""
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT id::text, feed_url, country, language, fetch_interval_minutes"
                " FROM sources WHERE feed_url IS NOT NULL ORDER BY created_at, id"
            )
            rows = await cur.fetchall()
        return [
            Source(id=id_, feed_url=url, country=country, language=lang, interval_minutes=mins)
            for id_, url, country, lang, mins in rows
        ]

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
