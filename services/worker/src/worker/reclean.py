"""Re-clean titles and summaries that were stored before `worker.clean` existed (#480).

Older fetches kept feed descriptions as raw HTML, and a UTF-8 feed with one broken
byte was read as Windows-1252, storing `nÃ¼kleer` for `nükleer` (#794). This rewrites
`articles.title`, `articles.summary` and the same columns of `raw_items` in place,
repairing that mojibake and applying the cleaning new fetches get. Nothing is deleted:
scores, embeddings and bookmarks stay.

A changed article is queued for a new embedding: its `embedding_model` is cleared (the
old vector stays until the embed step replaces it) and its embed failures are reset.

A text-less article's `content_hash` is the hash of its source, title and summary
(`extract.summary_hash`), so it is recomputed too, letting a later fetch of the same
item dedupe against it. If another article already has that hash, the old hash is
kept and the row is counted under `hash_kept`.

Dry run by default; `--apply` writes. In the beta stack:

    docker compose exec jobs python -m worker.reclean            # report only
    docker compose exec jobs python -m worker.reclean --apply    # rewrite
"""

import argparse
import asyncio
import sys
from dataclasses import dataclass
from typing import Any

from psycopg import errors
from psycopg_pool import AsyncConnectionPool

from worker.clean import clean_summary, clean_title
from worker.config import get_settings
from worker.encoding import fix_mojibake
from worker.extract import summary_hash_of

BATCH = 500
#: Queues an article for `worker.embed` without dropping its current vector.
REEMBED = "embedding_model = NULL, embed_attempts = 0, embed_failed_at = NULL"


@dataclass
class Counts:
    articles: int = 0
    articles_changed: int = 0
    hash_kept: int = 0
    raw_items: int = 0
    raw_items_changed: int = 0


def cleaned(title: str, summary: str | None) -> tuple[str, str | None]:
    """Repair mojibake in and clean title and summary; a title that would be empty keeps
    its old value."""
    new_title = clean_title(fix_mojibake(title)) or title
    return new_title, clean_summary(fix_mojibake(summary) if summary else summary, new_title)


async def reclean(pool: AsyncConnectionPool[Any], *, apply: bool) -> Counts:
    counts = Counts()
    await _articles(pool, counts, apply)
    await _raw_items(pool, counts, apply)
    return counts


async def _articles(pool: AsyncConnectionPool[Any], counts: Counts, apply: bool) -> None:
    last = "00000000-0000-0000-0000-000000000000"
    while True:
        async with pool.connection() as conn:
            cur = await conn.execute(
                "SELECT id::text, source_id::text, title, summary, text IS NULL FROM articles"
                " WHERE id > %s ORDER BY id LIMIT %s",
                (last, BATCH),
            )
            rows = await cur.fetchall()
            if not rows:
                return
            last = rows[-1][0]
            for id_, source_id, title, summary, textless in rows:
                counts.articles += 1
                new_title, new_summary = cleaned(title, summary)
                if (new_title, new_summary) == (title, summary):
                    continue
                counts.articles_changed += 1
                if not apply:
                    continue
                if textless:
                    try:
                        async with conn.transaction():
                            await conn.execute(
                                "UPDATE articles SET title = %s, summary = %s, content_hash = %s,"
                                f" {REEMBED} WHERE id = %s",
                                (
                                    new_title,
                                    new_summary,
                                    summary_hash_of(source_id, new_title, new_summary),
                                    id_,
                                ),
                            )
                        continue
                    except errors.UniqueViolation:
                        counts.hash_kept += 1
                await conn.execute(
                    f"UPDATE articles SET title = %s, summary = %s, {REEMBED} WHERE id = %s",
                    (new_title, new_summary, id_),
                )


async def _raw_items(pool: AsyncConnectionPool[Any], counts: Counts, apply: bool) -> None:
    last = "00000000-0000-0000-0000-000000000000"
    while True:
        async with pool.connection() as conn:
            cur = await conn.execute(
                "SELECT id::text, title, summary FROM raw_items WHERE id > %s ORDER BY id LIMIT %s",
                (last, BATCH),
            )
            rows = await cur.fetchall()
            if not rows:
                return
            last = rows[-1][0]
            for id_, title, summary in rows:
                counts.raw_items += 1
                new_title, new_summary = cleaned(title, summary)
                if (new_title, new_summary) == (title, summary):
                    continue
                counts.raw_items_changed += 1
                if apply:
                    await conn.execute(
                        "UPDATE raw_items SET title = %s, summary = %s WHERE id = %s",
                        (new_title, new_summary, id_),
                    )


def report(counts: Counts, *, apply: bool) -> str:
    verb = "cleaned" if apply else "would clean"
    lines = [
        f"articles: {verb} {counts.articles_changed} of {counts.articles}"
        f" ({'queued' if apply else 'would queue'} for re-embedding)",
        f"raw items: {verb} {counts.raw_items_changed} of {counts.raw_items}",
    ]
    if counts.hash_kept:
        lines.append(
            f"articles that kept their old hash (another has the new one): {counts.hash_kept}"
        )
    if not apply:
        lines.append("dry run: nothing written; run again with --apply")
    return "\n".join(lines)


async def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="python -m worker.reclean", description=__doc__)
    parser.add_argument("--apply", action="store_true", help="write the changes")
    args = parser.parse_args(argv)
    pool: AsyncConnectionPool[Any] = AsyncConnectionPool(
        get_settings().database_url, min_size=1, max_size=1, open=False
    )
    await pool.open()
    try:
        counts = await reclean(pool, apply=args.apply)
    finally:
        await pool.close()
    print(report(counts, apply=args.apply))
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main(sys.argv[1:])))
