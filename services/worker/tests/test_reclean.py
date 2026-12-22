import uuid
from datetime import UTC, datetime
from typing import Any

from psycopg_pool import AsyncConnectionPool

from worker.extract import summary_hash_of
from worker.reclean import cleaned, reclean, report

NOW = datetime(2026, 12, 10, tzinfo=UTC)
TITLE = "Özel: “Emrivakiyle getirdiler”"
HTML = (
    "<p>Özel, başkanın Ankara&#8217;ya götürüldüğünü söyledi.</p>"
    '<p><a href="https://m.example/a">Özel: “Emrivakiyle getirdiler”</a> <a href="#">Medya</a></p>'
)
CLEAN = "Özel, başkanın Ankara’ya götürüldüğünü söyledi."


async def add_source(conn: Any) -> str:
    id_ = str(uuid.uuid4())
    await conn.execute(
        "INSERT INTO sources (id, name, url, feed_url, country, language)"
        " VALUES (%s, %s, %s, %s, 'TR', 'tr')",
        (id_, id_, f"https://{id_}.example/", f"https://{id_}.example/rss"),
    )
    return id_


async def add_article(
    conn: Any, source: str, url: str, title: str, summary: str | None, text: str | None = None
) -> str:
    cur = await conn.execute(
        "INSERT INTO articles (source_id, url, title, summary, text, language, country,"
        " published_at, content_hash) VALUES (%s, %s, %s, %s, %s, 'tr', 'TR', %s, %s)"
        " RETURNING id::text",
        (source, url, title, summary, text, NOW, summary_hash_of(source, title, summary)),
    )
    row = await cur.fetchone()
    assert row
    return str(row[0])


async def article(conn: Any, id_: str) -> tuple[Any, ...]:
    cur = await conn.execute(
        "SELECT title, summary, content_hash FROM articles WHERE id = %s", (id_,)
    )
    row = await cur.fetchone()
    assert row
    return tuple(row)


GARBLED_TITLE = "nÃ¼kleer mÃ¼dahale kapasitesini artÄ±rmak iÃ§in"
FIXED_TITLE = "nükleer müdahale kapasitesini artırmak için"
GARBLED_SUMMARY = "BakanÄ±n aÃ§Ä±klamasÄ± Ä°stanbulâ€™da yapÄ±ldÄ±."
FIXED_SUMMARY = "Bakanın açıklaması İstanbul’da yapıldı."


def test_cleaned_repairs_mojibake() -> None:
    assert cleaned(GARBLED_TITLE, GARBLED_SUMMARY) == (FIXED_TITLE, FIXED_SUMMARY)
    assert cleaned(FIXED_TITLE, FIXED_SUMMARY) == (FIXED_TITLE, FIXED_SUMMARY)


async def embed_state(conn: Any, id_: str) -> tuple[Any, ...]:
    cur = await conn.execute(
        "SELECT embedding IS NOT NULL, embedding_model, embed_attempts,"
        " embed_failed_at IS NOT NULL FROM articles WHERE id = %s",
        (id_,),
    )
    row = await cur.fetchone()
    assert row
    return tuple(row)


async def embed(conn: Any, id_: str) -> None:
    await conn.execute(
        "UPDATE articles SET embedding = %s::vector, embedding_model = 'bge-m3@1',"
        " embed_attempts = 2, embed_failed_at = %s WHERE id = %s",
        ("[" + ",".join(["0.1"] * 1024) + "]", NOW, id_),
    )


async def test_apply_repairs_mojibake_and_queues_a_new_embedding(
    pg_pool: AsyncConnectionPool[Any],
) -> None:
    async with pg_pool.connection() as conn:
        source = await add_source(conn)
        garbled = await add_article(
            conn, source, "https://m.example/g", GARBLED_TITLE, GARBLED_SUMMARY
        )
        fine = await add_article(conn, source, "https://m.example/f", "Başlık", CLEAN)
        await embed(conn, garbled)
        await embed(conn, fine)

    counts = await reclean(pg_pool, apply=True)

    assert counts.articles_changed == 1
    async with pg_pool.connection() as conn:
        assert await article(conn, garbled) == (
            FIXED_TITLE, FIXED_SUMMARY, summary_hash_of(source, FIXED_TITLE, FIXED_SUMMARY)
        )  # fmt: skip
        # The old vector stays until the embed step replaces it.
        assert await embed_state(conn, garbled) == (True, None, 0, False)
        assert await embed_state(conn, fine) == (True, "bge-m3@1", 2, True)
    assert "queued for re-embedding" in report(counts, apply=True)


def test_cleaned_keeps_a_title_that_would_be_empty() -> None:
    assert cleaned("<b></b>", "<p>Body</p>") == ("<b></b>", "Body")
    assert cleaned(TITLE, HTML) == (TITLE, CLEAN)


async def test_dry_run_counts_without_writing(pg_pool: AsyncConnectionPool[Any]) -> None:
    async with pg_pool.connection() as conn:
        source = await add_source(conn)
        dirty = await add_article(conn, source, "https://m.example/a", TITLE, HTML)
        await add_article(conn, source, "https://m.example/b", "Başlık", CLEAN)
        before = await article(conn, dirty)

    counts = await reclean(pg_pool, apply=False)

    assert (counts.articles, counts.articles_changed) == (2, 1)
    async with pg_pool.connection() as conn:
        assert await article(conn, dirty) == before
    assert "dry run" in report(counts, apply=False)


async def test_apply_rewrites_articles_and_raw_items(pg_pool: AsyncConnectionPool[Any]) -> None:
    async with pg_pool.connection() as conn:
        source = await add_source(conn)
        textless = await add_article(conn, source, "https://m.example/a", TITLE, HTML)
        with_text = await add_article(
            conn, source, "https://m.example/c", "Başlık", "Başlık", text="Gövde metni."
        )
        await conn.execute(
            "INSERT INTO raw_items (source_id, guid, url, title, summary, language, country,"
            " published_at) VALUES (%s, 'g1', 'https://m.example/a', %s, %s, 'tr', 'TR', %s)",
            (source, TITLE, HTML, NOW),
        )
        text_hash = (await article(conn, with_text))[2]

    counts = await reclean(pg_pool, apply=True)

    assert (counts.articles_changed, counts.raw_items_changed, counts.hash_kept) == (2, 1, 0)
    async with pg_pool.connection() as conn:
        assert await article(conn, textless) == (
            TITLE, CLEAN, summary_hash_of(source, TITLE, CLEAN)
        )  # fmt: skip
        # Articles with text keep their body-text hash; the summary repeated the title.
        assert await article(conn, with_text) == ("Başlık", None, text_hash)
        cur = await conn.execute("SELECT title, summary FROM raw_items")
        assert await cur.fetchall() == [(TITLE, CLEAN)]
    # A second run finds nothing left to do.
    assert (await reclean(pg_pool, apply=True)).articles_changed == 0


async def test_hash_collision_keeps_the_old_hash(pg_pool: AsyncConnectionPool[Any]) -> None:
    async with pg_pool.connection() as conn:
        source = await add_source(conn)
        await add_article(conn, source, "https://m.example/clean", TITLE, CLEAN)
        dirty = await add_article(conn, source, "https://m.example/dirty", TITLE, HTML)
        old_hash = (await article(conn, dirty))[2]

    counts = await reclean(pg_pool, apply=True)

    assert counts.hash_kept == 1
    async with pg_pool.connection() as conn:
        assert await article(conn, dirty) == (TITLE, CLEAN, old_hash)
