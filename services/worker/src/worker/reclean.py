"""Re-clean titles and summaries that were stored before `worker.clean` existed (#480).

Older fetches kept feed descriptions as raw HTML. This rewrites `articles.title`,
`articles.summary` and the same columns of `raw_items` in place, with the cleaning
new fetches get. Nothing is deleted: scores, embeddings and bookmarks stay.

It also repairs titles and summaries stored garbled ("nÃ¼kleer" for "nükleer", #794).
Their embeddings were made from the garbled text, so those articles are queued for a new
one; the old vector stays until the embed job replaces it.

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


@dataclass
class Counts:
    articles: int = 0
    articles_changed: int = 0
    #: Of the changed articles, those whose text was garbled; they are embedded again.
    articles_garbled: int = 0
    hash_kept: int = 0
    raw_items: int = 0
    raw_items_changed: int = 0


def cleaned(title: str, summary: str | None) -> tuple[str, str | None]:
    """Repair and clean title and summary; a title that would be empty keeps its old value."""
    title, summary = _ungarbled(title, summary)
    new_title = clean_title(title) or title
    return new_title, clean_summary(summary, new_title)


def _ungarbled(title: str, summary: str | None) -> tuple[str, str | None]:
    return fix_mojibake(title), summary and fix_mojibake(summary)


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
                garbled = _ungarbled(title, summary) != (title, summary)
                counts.articles_garbled += garbled
                if not apply:
                    continue
                if garbled:
                    # No model version: `pending_embeddings` picks the article up again.
                    await conn.execute(
                        "UPDATE articles SET embedding_model = NULL, embed_attempts = 0,"
                        " embed_failed_at = NULL WHERE id = %s",
                        (id_,),
                    )
                if textless:
                    try:
                        async with conn.transaction():
                            await conn.execute(
                                "UPDATE articles SET title = %s, summary = %s, content_hash = %s"
                                " WHERE id = %s",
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
                    "UPDATE articles SET title = %s, summary = %s WHERE id = %s",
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
        f"articles: {verb} {counts.articles_changed} of {counts.articles}",
        f"raw items: {verb} {counts.raw_items_changed} of {counts.raw_items}",
    ]
    if counts.articles_garbled:
        lines.append(
            f"of those articles, garbled (to be embedded again): {counts.articles_garbled}"
        )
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
