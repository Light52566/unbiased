"""Category step (#461): articles get categories from their outlet's section or event."""

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from psycopg_pool import AsyncConnectionPool

from worker.categorise import (
    CATEGORY_WINDOW,
    EVENT_ASSIGNER,
    SECTION_ASSIGNER,
    Assignment,
    CategoriseResult,
    CategoryItem,
    SectionMatcher,
    assign,
    categories_file,
    categorise,
    section_key,
)
from worker.store import PostgresCategoryStore
from worker.topics import load_topics

MATCHER = SectionMatcher.build(load_topics(categories_file()))
NOW = datetime(2026, 12, 24, 9, 0, tzinfo=UTC)


@pytest.mark.parametrize(
    ("url", "feed_categories", "expected"),
    [
        ("https://haber.example.com.tr/ekonomi/faiz-karari", (), ["economy"]),
        ("https://haber.example.com.tr/haber/yangin-1", ("Kültür Sanat",), ["arts-culture"]),
        ("https://haber.example.com.tr/BİLİM-TEKNOLOJİ/uydu", (), ["science-tech"]),
        ("https://www.example.de/politik/ausland/gipfel-1.html", (), ["politics", "world"]),
        ("https://example.pl/artykul/1", ("Społeczeństwo",), ["society"]),
        ("https://sport.example.pl/mecz", (), ["sports"]),
        ("https://news.example.com/a/1", ("Entertainment > Movies",), ["arts-culture"]),
        # The section wins over the feed's loose keywords.
        ("https://example.es/economia/pib", ("Televisión", "Política"), ["economy"]),
        # At most two, the main one first.
        ("https://example.com/world/politics/health/x", (), ["world", "politics"]),
        # Whole segments only, and mixed or unknown sections give nothing.
        ("https://haber.example.com.tr/gundem/ekonomi-bakani-konustu", ("Son Dakika",), []),
        ("https://world.com/story", (), []),
    ],
)
def test_section(url: str, feed_categories: tuple[str, ...], expected: list[str]) -> None:
    assert MATCHER.match(url, feed_categories) == expected


def test_section_key_ignores_case_accents_and_separators() -> None:
    assert (
        section_key("Kültür  Sanat") == section_key("kultur-sanat") == section_key("KULTUR_SANAT")
    )


def test_a_term_in_two_categories_is_rejected() -> None:
    with pytest.raises(ValueError, match="'kultur-sanat' is in both 'a' and 'b'"):
        SectionMatcher.build({"a": ["Kültür Sanat"], "b": ["kultur-sanat"]})


def item(id_: str, section: str, event: str | None = None) -> CategoryItem:
    return CategoryItem(id_, f"https://example.com/{section}/{id_}", (), event)


def test_an_article_without_a_section_follows_its_event() -> None:
    result = assign(
        [
            item("de", "wirtschaft", "e"),
            item("tr", "ekonomi", "e"),
            item("fr", "politique", "e"),
            item("none", "gundem", "e"),
        ],
        MATCHER,
    )
    assert result["none"] == [Assignment("economy", EVENT_ASSIGNER, 0.667)]
    assert result["fr"] == [Assignment("politics", SECTION_ASSIGNER)]  # keeps its own


def test_no_majority_no_event_or_no_section_in_the_event_gives_nothing() -> None:
    result = assign(
        [
            item("a", "economy", "split"),
            item("b", "politics", "split"),
            item("c", "gundem", "split"),
            item("d", "gundem"),
            item("e", "gundem", "bare"),
        ],
        MATCHER,
    )
    assert result["c"] == result["d"] == result["e"] == []


def test_rows_of_other_assigners_win_and_vote_in_the_event() -> None:
    event = Assignment("economy", EVENT_ASSIGNER, 1.0)
    llm = CategoryItem(
        "llm", "https://example.com/gundem/1", (), "e", frozenset({event}), ("health",)
    )
    result = assign([llm, item("bare", "gundem", "e")], MATCHER)
    assert result == {"llm": [], "bare": [Assignment("health", EVENT_ASSIGNER, 1.0)]}


def test_event_categories_outlive_the_event() -> None:
    event = Assignment("economy", EVENT_ASSIGNER, 0.667)
    gone = CategoryItem("a", "https://example.com/gundem/1", (), None, frozenset({event}))
    assert assign([gone], MATCHER) == {"a": [event]}


async def test_postgres_run(pg_pool: AsyncConnectionPool[Any]) -> None:
    source, event = str(uuid.uuid4()), str(uuid.uuid4())
    ids = {k: str(uuid.uuid4()) for k in ("tagged", "sectioned", "bare", "manual", "old")}
    old = NOW - CATEGORY_WINDOW - timedelta(hours=1)
    async with pg_pool.connection() as conn:
        await conn.execute("DELETE FROM topics")
        await conn.execute("DELETE FROM events")
        for topic in load_topics(categories_file()):
            await conn.execute(
                'INSERT INTO topics (id, name) VALUES (%s, \'{"en": "x"}\')', [topic]
            )
        await conn.execute(
            "INSERT INTO sources (id, name, url, country, language)"
            " VALUES (%s, 'Haber', 'https://haber.example.com.tr/', 'TR', 'tr')",
            [source],
        )
        for key, path in {
            "tagged": "haber/konser",
            "sectioned": "ekonomi/faiz",
            "bare": "gundem/faiz",
            "manual": "spor/mac",
            "old": "ekonomi/eski",
        }.items():
            await conn.execute(
                "INSERT INTO articles (id, source_id, url, title, language, country,"
                " published_at, content_hash) VALUES (%s, %s, %s, %s, 'tr', 'TR', %s, %s)",
                (ids[key], source, f"https://haber.example.com.tr/{path}", key,
                 old if key == "old" else NOW, key),
            )  # fmt: skip
        # The feed's link differs from the page's canonical URL; the title still matches.
        await conn.execute(
            "INSERT INTO raw_items (source_id, guid, url, title, language, country,"
            " published_at, categories) VALUES (%s, 'g', 'https://haber.example.com.tr/?p=1',"
            " 'tagged', 'tr', 'TR', %s, %s)",
            (source, NOW, ["Kültür Sanat"]),
        )
        await conn.execute(
            "INSERT INTO events (id, first_seen_at, last_seen_at, article_count)"
            " VALUES (%s, %s, %s, 2)",
            (event, NOW, NOW),
        )
        for key in ("sectioned", "bare"):
            await conn.execute(
                "INSERT INTO event_articles (event_id, article_id) VALUES (%s, %s)",
                (event, ids[key]),
            )
        # An older version's row is replaced; a row set by hand is kept.
        await conn.execute(
            "INSERT INTO article_topics (article_id, topic_id, assigned_by)"
            " VALUES (%s, 'health', 'topic-section@0.9.0'), (%s, 'health', 'manual')",
            (ids["sectioned"], ids["manual"]),
        )

    store = PostgresCategoryStore(pg_pool)
    assert await categorise(store, MATCHER, now=NOW) == CategoriseResult(4, 4, 3)
    assert await categorise(store, MATCHER, now=NOW) == CategoriseResult(4, 4, 0)  # settled
    # The full run also reaches the article published before the window.
    everything = await categorise(store, MATCHER, now=NOW, everything=True)
    assert everything == CategoriseResult(5, 5, 1)
    async with pg_pool.connection() as conn:
        cur = await conn.execute(
            "SELECT a.title, t.topic_id, t.assigned_by FROM article_topics t"
            " JOIN articles a ON a.id = t.article_id ORDER BY 1"
        )
        assert await cur.fetchall() == [
            ("bare", "economy", EVENT_ASSIGNER),
            ("manual", "health", "manual"),
            ("old", "economy", SECTION_ASSIGNER),
            ("sectioned", "economy", SECTION_ASSIGNER),
            ("tagged", "arts-culture", SECTION_ASSIGNER),
        ]
