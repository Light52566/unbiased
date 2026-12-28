"""Nightly event prune (#618): events last seen more than CLUSTER_WINDOW ago are deleted
with their memberships and the redirects into them; their articles stay.

Uses the real BGE-M3 vectors of tests/fixtures/embeddings/bge_m3.json (Turkish stories
in the quiet and the live event). The Postgres tests are skipped without DATABASE_URL.
"""

import json
import logging
import uuid
from dataclasses import asdict
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from psycopg_pool import AsyncConnectionPool

from worker.cluster import CLUSTER_WINDOW, ClusterResult, cluster_pending
from worker.config import Settings, get_settings
from worker.embed import MODEL_VERSION
from worker.jobs import cluster_articles, delete_quiet_events
from worker.prune import (
    CLIENT_ACTIVITY_RETENTION,
    EVENT_RETENTION,
    FEEDBACK_RETENTION,
    SNIPPET_RETENTION,
    USAGE_EVENT_RETENTION,
    prune_client_activity,
    prune_feedback,
    prune_fetch_outcomes,
    prune_quiet_events,
    prune_snippets,
    prune_usage_events,
)
from worker.store import PostgresClusterStore, PostgresPruneStore, _vector

FIXTURE = json.loads((Path(__file__).parent / "fixtures/embeddings/bge_m3.json").read_text())
STORIES: dict[str, dict[str, Any]] = {s["key"]: s for s in FIXTURE["stories"]}
NOW = datetime(2026, 12, 12, 3, 36, tzinfo=UTC)
THRESHOLD = Settings().cluster_similarity_threshold


def test_events_are_kept_as_long_as_they_take_articles() -> None:
    assert CLUSTER_WINDOW == EVENT_RETENTION == timedelta(days=7)


class RecordingStore:
    def __init__(self) -> None:
        self.cutoffs: list[datetime] = []
        self.days: list[date] = []
        self.activity_days: list[date] = []
        self.snippet_cutoffs: list[datetime] = []
        self.feedback_cutoffs: list[datetime] = []
        self.usage_days: list[date] = []

    async def delete_events_last_seen_before(self, cutoff: datetime) -> int:
        self.cutoffs.append(cutoff)
        return 3

    async def delete_fetch_outcomes_before(self, day: date) -> int:
        self.days.append(day)
        return 5

    async def delete_client_activity_before(self, day: date) -> int:
        self.activity_days.append(day)
        return 7

    async def delete_snippets_created_before(self, cutoff: datetime) -> int:
        self.snippet_cutoffs.append(cutoff)
        return 2

    async def delete_anonymous_feedback_created_before(self, cutoff: datetime) -> int:
        self.feedback_cutoffs.append(cutoff)
        return 4

    async def delete_usage_events_before(self, day: date) -> int:
        self.usage_days.append(day)
        return 6


def test_retention_defaults_match_the_privacy_policy() -> None:
    # Agreed by the maintainer (#733): 12 months of client activity, 30 days of snippets.
    settings = Settings()
    activity = timedelta(days=settings.client_activity_retention_days)
    assert activity == CLIENT_ACTIVITY_RETENTION == timedelta(days=365)
    snippets = timedelta(days=settings.snippet_retention_days)
    assert snippets == SNIPPET_RETENTION == timedelta(days=30)
    # Proposed in #904: 12 months of feedback sent without an account.
    feedback = timedelta(days=settings.feedback_retention_days)
    assert feedback == FEEDBACK_RETENTION == timedelta(days=365)
    # #320: 12 months of consented usage events.
    usage = timedelta(days=settings.usage_event_retention_days)
    assert usage == USAGE_EVENT_RETENTION == timedelta(days=365)


def test_retention_is_configurable(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CLIENT_ACTIVITY_RETENTION_DAYS", "90")
    monkeypatch.setenv("SNIPPET_RETENTION_DAYS", "7")
    monkeypatch.setenv("FEEDBACK_RETENTION_DAYS", "30")
    monkeypatch.setenv("USAGE_EVENT_RETENTION_DAYS", "60")
    settings = Settings()
    assert (
        settings.client_activity_retention_days,
        settings.snippet_retention_days,
        settings.feedback_retention_days,
        settings.usage_event_retention_days,
    ) == (90, 7, 30, 60)


async def test_prune_deletes_usage_events_older_than_12_months(
    caplog: pytest.LogCaptureFixture,
) -> None:
    store = RecordingStore()
    with caplog.at_level(logging.INFO, logger="worker.prune"):
        assert await prune_usage_events(store, now=NOW) == 6
    # 2026-12-12 minus 365 days: rows of 2025-12-12 stay, earlier ones go.
    assert store.usage_days == [date(2025, 12, 12)]
    assert "deleted 6 usage event rows" in caplog.text


async def test_prune_deletes_anonymous_feedback_older_than_12_months(
    caplog: pytest.LogCaptureFixture,
) -> None:
    store = RecordingStore()
    with caplog.at_level(logging.INFO, logger="worker.prune"):
        assert await prune_feedback(store, now=NOW) == 4
    assert store.feedback_cutoffs == [NOW - timedelta(days=365)]
    assert "deleted 4 anonymous feedback messages" in caplog.text


async def test_prune_deletes_client_activity_older_than_12_months(
    caplog: pytest.LogCaptureFixture,
) -> None:
    store = RecordingStore()
    with caplog.at_level(logging.INFO, logger="worker.prune"):
        assert await prune_client_activity(store, now=NOW) == 7
    # 2026-12-12 minus 365 days: rows of 2025-12-12 stay, earlier ones go.
    assert store.activity_days == [date(2025, 12, 12)]
    assert "deleted 7 client activity rows" in caplog.text


async def test_prune_deletes_snippets_older_than_30_days(
    caplog: pytest.LogCaptureFixture,
) -> None:
    store = RecordingStore()
    with caplog.at_level(logging.INFO, logger="worker.prune"):
        assert await prune_snippets(store, now=NOW) == 2
        assert await prune_snippets(store, now=NOW, retention=timedelta(days=7)) == 2
    assert store.snippet_cutoffs == [NOW - timedelta(days=30), NOW - timedelta(days=7)]
    assert "deleted 2 snippets" in caplog.text


async def test_prune_deletes_fetch_outcomes_older_than_90_days(
    caplog: pytest.LogCaptureFixture,
) -> None:
    store = RecordingStore()
    with caplog.at_level(logging.INFO, logger="worker.prune"):
        assert await prune_fetch_outcomes(store, now=NOW) == 5
    # 2026-12-12 minus 90 days: rows of 2026-09-13 stay, earlier ones go.
    assert store.days == [date(2026, 9, 13)]
    assert "deleted 5 fetch outcome rows" in caplog.text


async def test_prune_deletes_events_quiet_for_a_week(caplog: pytest.LogCaptureFixture) -> None:
    store = RecordingStore()
    with caplog.at_level(logging.INFO, logger="worker.prune"):
        assert await prune_quiet_events(store, now=NOW) == 3
    assert store.cutoffs == [NOW - timedelta(days=7)]
    assert "deleted 3 events" in caplog.text


# --- Postgres -----------------------------------------------------------------------


class Db:
    def __init__(self, pool: AsyncConnectionPool[Any], source: str) -> None:
        self.pool, self.source = pool, source
        self.ids: dict[str, str] = {}

    async def add(self, key: str, published_at: datetime) -> str:
        s = STORIES[key]
        id_ = self.ids[key] = str(uuid.uuid4())
        async with self.pool.connection() as conn:
            await conn.execute(
                "INSERT INTO articles (id, source_id, url, title, summary, language, country,"
                " published_at, embedding, embedding_model)"
                " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s::vector, %s)",
                (id_, self.source, f"https://haber.example/{id_}", s["title"], s["summary"],
                 s["language"], s["country"], published_at, _vector(s["vector"]),
                 MODEL_VERSION),
            )  # fmt: skip
        return id_

    async def cluster(self, now: datetime | None = None, limit: int = 50) -> ClusterResult:
        return await cluster_pending(
            PostgresClusterStore(self.pool),
            model_version=MODEL_VERSION,
            threshold=THRESHOLD,
            limit=limit,
            now=now,
        )

    async def one(self, query: str, *params: Any) -> Any:
        async with self.pool.connection() as conn:
            cur = await conn.execute(query, params)
            row = await cur.fetchone()
        return None if row is None else row[0]

    async def event_of(self, key: str) -> str | None:
        value = await self.one(
            "SELECT event_id::text FROM event_articles WHERE article_id = %s", self.ids[key]
        )
        return None if value is None else str(value)

    async def redirect(self, to_event: str) -> str:
        from_event = str(uuid.uuid4())
        async with self.pool.connection() as conn:
            await conn.execute(
                "INSERT INTO event_redirects (from_event_id, to_event_id) VALUES (%s, %s)",
                (from_event, to_event),
            )
        return from_event


@pytest.fixture
async def db(pg_pool: AsyncConnectionPool[Any]) -> Db:
    source = str(uuid.uuid4())
    async with pg_pool.connection() as conn:
        await conn.execute(
            "TRUNCATE events, client_activity, snippets, feedback, usage_events CASCADE"
        )
        await conn.execute(
            "INSERT INTO sources (id, name, url, country, language)"
            " VALUES (%s, 'haber', 'https://haber.example/', 'TR', 'tr')",
            (source,),
        )
    return Db(pg_pool, source)


async def test_quiet_events_are_deleted_and_their_articles_stay(db: Db) -> None:
    # Two Turkish stories: a rate hike last seen 6 days ago, a quake last seen 8 days ago.
    await db.add("tr_rates", NOW - timedelta(days=6))
    quake_article = await db.add("tr_quake", NOW - timedelta(days=8))
    assert await db.cluster() == ClusterResult(opened=2)
    rates, quake = await db.event_of("tr_rates"), await db.event_of("tr_quake")
    assert rates and quake and rates != quake
    into_rates, into_quake = await db.redirect(rates), await db.redirect(quake)
    async with db.pool.connection() as conn:
        await conn.execute(
            "INSERT INTO bias_axes (id, name, description, negative_pole, positive_pole)"
            " VALUES ('economic', '{}', '{}', '{}', '{}') ON CONFLICT DO NOTHING"
        )
        await conn.execute(
            "INSERT INTO article_scores (article_id, axis_id, scorer_version, value,"
            " confidence) VALUES (%s, 'economic', 'test@1', 0.1, 0.5)",
            (quake_article,),
        )

    assert await prune_quiet_events(PostgresPruneStore(db.pool), now=NOW) == 1

    # The quake event, its membership and the redirect into it are gone.
    assert await db.one("SELECT count(*) FROM events WHERE id = %s", quake) == 0
    assert await db.event_of("tr_quake") is None
    assert await db.one("SELECT count(*) FROM event_redirects WHERE from_event_id = %s",
                        into_quake) == 0  # fmt: skip
    # Its article and score stay.
    assert await db.one("SELECT count(*) FROM articles WHERE id = %s", quake_article) == 1
    assert await db.one("SELECT count(*) FROM article_scores WHERE article_id = %s",
                        quake_article) == 1  # fmt: skip
    # The rate hike event, last seen 6 days ago, keeps its article and redirect.
    assert await db.event_of("tr_rates") == rates
    assert await db.one("SELECT to_event_id::text FROM event_redirects"
                        " WHERE from_event_id = %s", into_rates) == rates  # fmt: skip

    # A new story joins the 6-day-old event; the freed quake article, older than the
    # window, is not put back into an event the next prune would delete (#620).
    await db.add("en_rates", NOW)
    assert await db.cluster(now=NOW) == ClusterResult(attached=1)
    assert await db.event_of("en_rates") == rates
    assert await db.one("SELECT article_count FROM events WHERE id = %s", rates) == 2
    assert await db.event_of("tr_quake") is None
    assert await db.one("SELECT count(*) FROM events") == 1


async def test_articles_older_than_the_window_never_open_events(db: Db) -> None:
    # Turkish and German stories freed by a prune, all older than the window, and a new
    # Turkish story published now.
    await db.add("tr_quake", NOW - timedelta(days=9))
    await db.add("de_flood", NOW - CLUSTER_WINDOW - timedelta(seconds=1))
    await db.add("tr_rates", NOW - timedelta(days=8))
    await db.add("de_rates", NOW)
    # The new story is clustered even in a batch of one: the old ones are not ahead of it.
    assert await db.cluster(now=NOW, limit=1) == ClusterResult(opened=1)
    assert await db.event_of("de_rates") is not None
    assert await db.cluster(now=NOW) == ClusterResult()
    for key in ("tr_quake", "de_flood", "tr_rates"):
        assert await db.event_of(key) is None
    # No event was opened by an article older than the window, so the prune deletes none.
    assert await db.one("SELECT count(*) FROM events WHERE last_seen_at < %s",
                        NOW - CLUSTER_WINDOW) == 0  # fmt: skip
    assert await prune_quiet_events(PostgresPruneStore(db.pool), now=NOW) == 0


async def test_an_article_published_exactly_a_window_ago_is_still_clustered(db: Db) -> None:
    await db.add("tr_quake", NOW - CLUSTER_WINDOW)
    assert await db.cluster(now=NOW) == ClusterResult(opened=1)
    assert await prune_quiet_events(PostgresPruneStore(db.pool), now=NOW) == 0


async def test_job_returns_the_number_deleted(db: Db) -> None:
    now = datetime.now(UTC)
    await db.add("tr_quake", now - timedelta(days=8))
    await db.add("en_derby", now - timedelta(days=6))
    assert await db.cluster() == ClusterResult(opened=2)
    assert await delete_quiet_events({"pool": db.pool}) == {
        "deleted": 1,
        "fetch_outcomes_deleted": 0,
        "client_activity_deleted": 0,
        "snippets_deleted": 0,
        "feedback_deleted": 0,
        "usage_events_deleted": 0,
    }
    assert await db.event_of("tr_quake") is None
    assert await db.event_of("en_derby") is not None
    # The cluster job leaves the freed, week-old article out of any event.
    assert await cluster_articles({"pool": db.pool}) == asdict(ClusterResult())
    assert await db.event_of("tr_quake") is None


async def add_outcome(db: Db, day: date, status: str = "ok", count: int = 1) -> None:
    async with db.pool.connection() as conn:
        await conn.execute(
            "INSERT INTO fetch_outcomes (day, source_id, status, count) VALUES (%s, %s, %s, %s)",
            (day, db.source, status, count),
        )


async def test_fetch_outcomes_older_than_90_days_are_deleted(db: Db) -> None:
    today = NOW.date()
    await add_outcome(db, today)
    await add_outcome(db, today - timedelta(days=90), "timeout")
    await add_outcome(db, today - timedelta(days=91), "http_error", 4)
    await add_outcome(db, today - timedelta(days=200))

    assert await prune_fetch_outcomes(PostgresPruneStore(db.pool), now=NOW) == 2

    async with db.pool.connection() as conn:
        cur = await conn.execute("SELECT day, status FROM fetch_outcomes ORDER BY day")
        rows = await cur.fetchall()
    assert rows == [(today - timedelta(days=90), "timeout"), (today, "ok")]


async def test_job_also_deletes_old_fetch_outcomes(db: Db) -> None:
    today = datetime.now(UTC).date()
    await add_outcome(db, today)
    await add_outcome(db, today - timedelta(days=91))
    assert await delete_quiet_events({"pool": db.pool}) == {
        "deleted": 0,
        "fetch_outcomes_deleted": 1,
        "client_activity_deleted": 0,
        "snippets_deleted": 0,
        "feedback_deleted": 0,
        "usage_events_deleted": 0,
    }
    assert await db.one("SELECT count(*) FROM fetch_outcomes") == 1


async def add_activity(db: Db, day: date) -> None:
    async with db.pool.connection() as conn:
        await conn.execute(
            "INSERT INTO client_activity (day, client_hash) VALUES (%s, %s)",
            (day, uuid.uuid4().hex * 2),
        )


async def add_snippet(db: Db, text: str, language: str, created_at: datetime) -> None:
    async with db.pool.connection() as conn:
        await conn.execute(
            "INSERT INTO snippets (text, language, created_at) VALUES (%s, %s, %s)",
            (text, language, created_at),
        )


async def test_client_activity_older_than_12_months_is_deleted(db: Db) -> None:
    today = NOW.date()
    await add_activity(db, today)
    await add_activity(db, today - timedelta(days=365))
    await add_activity(db, today - timedelta(days=366))
    await add_activity(db, today - timedelta(days=500))

    assert await prune_client_activity(PostgresPruneStore(db.pool), now=NOW) == 2

    async with db.pool.connection() as conn:
        cur = await conn.execute("SELECT day FROM client_activity ORDER BY day")
        rows = await cur.fetchall()
    assert rows == [(today - timedelta(days=365),), (today,)]


async def test_snippets_older_than_30_days_are_deleted(db: Db) -> None:
    # Turkish and English snippets on each side of the cutoff.
    await add_snippet(db, "Merkez Bankası faizi yine artırdı.", "tr", NOW - timedelta(days=2))
    await add_snippet(db, "Rates rose again.", "en", NOW - timedelta(days=30))
    await add_snippet(db, "Deprem bölgesinde konutlar.", "tr", NOW - timedelta(days=31))
    await add_snippet(db, "Old news.", "en", NOW - timedelta(days=30, seconds=1))

    assert await prune_snippets(PostgresPruneStore(db.pool), now=NOW) == 2

    async with db.pool.connection() as conn:
        cur = await conn.execute("SELECT language, text FROM snippets ORDER BY created_at")
        rows = await cur.fetchall()
    assert rows == [("en", "Rates rose again."), ("tr", "Merkez Bankası faizi yine artırdı.")]


async def test_job_deletes_activity_and_snippets_past_the_configured_retention(
    db: Db, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("CLIENT_ACTIVITY_RETENTION_DAYS", "10")
    monkeypatch.setenv("SNIPPET_RETENTION_DAYS", "3")
    get_settings.cache_clear()
    try:
        now = datetime.now(UTC)
        await add_activity(db, now.date() - timedelta(days=5))
        await add_activity(db, now.date() - timedelta(days=11))
        await add_snippet(db, "Yeni metin.", "tr", now - timedelta(days=1))
        await add_snippet(db, "Eski metin.", "tr", now - timedelta(days=4))
        assert await delete_quiet_events({"pool": db.pool}) == {
            "deleted": 0,
            "fetch_outcomes_deleted": 0,
            "client_activity_deleted": 1,
            "snippets_deleted": 1,
            "feedback_deleted": 0,
            "usage_events_deleted": 0,
        }
    finally:
        get_settings.cache_clear()
    assert await db.one("SELECT count(*) FROM client_activity") == 1
    assert await db.one("SELECT text FROM snippets") == "Yeni metin."


async def add_feedback(db: Db, text: str, created_at: datetime, user_id: str | None) -> None:
    async with db.pool.connection() as conn:
        await conn.execute(
            "INSERT INTO feedback (user_id, text, app_version, platform, language, created_at)"
            " VALUES (%s, %s, '1.0.0', 'ios', 'tr', %s)",
            (user_id, text, created_at),
        )


async def add_user(db: Db) -> str:
    user_id = str(uuid.uuid4())
    async with db.pool.connection() as conn:
        await conn.execute(
            'INSERT INTO "user" (id, name, email) VALUES (%s, %s, %s)',
            (user_id, "Okur", f"{user_id}@example.com"),
        )
    return user_id


async def test_anonymous_feedback_older_than_12_months_is_deleted(db: Db) -> None:
    # Turkish feedback with and without an account, on each side of the cutoff.
    reader = await add_user(db)
    await add_feedback(db, "Yeni ve anonim.", NOW - timedelta(days=2), None)
    await add_feedback(db, "Tam bir yıl önce.", NOW - timedelta(days=365), None)
    await add_feedback(db, "Eski ve anonim.", NOW - timedelta(days=366), None)
    await add_feedback(db, "Eski, hesapla gönderildi.", NOW - timedelta(days=800), reader)

    assert await prune_feedback(PostgresPruneStore(db.pool), now=NOW) == 1

    async with db.pool.connection() as conn:
        cur = await conn.execute("SELECT text FROM feedback ORDER BY created_at")
        rows = await cur.fetchall()
    # Signed-in feedback stays however old it is: it goes when the account is deleted.
    assert rows == [("Eski, hesapla gönderildi.",), ("Tam bir yıl önce.",), ("Yeni ve anonim.",)]


async def test_job_deletes_anonymous_feedback_past_the_configured_retention(
    db: Db, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("FEEDBACK_RETENTION_DAYS", "30")
    get_settings.cache_clear()
    try:
        now = datetime.now(UTC)
        reader = await add_user(db)
        await add_feedback(db, "Yeni.", now - timedelta(days=1), None)
        await add_feedback(db, "Eski.", now - timedelta(days=31), None)
        await add_feedback(db, "Eski, hesapla.", now - timedelta(days=31), reader)
        result = await delete_quiet_events({"pool": db.pool})
    finally:
        get_settings.cache_clear()
    assert result["feedback_deleted"] == 1
    assert await db.one("SELECT count(*) FROM feedback") == 2


async def add_usage_event(db: Db, day: date, event: str = "feed_open") -> None:
    async with db.pool.connection() as conn:
        await conn.execute(
            "INSERT INTO usage_events (day, event, install_hash) VALUES (%s, %s, %s)",
            (day, event, uuid.uuid4().hex * 2),
        )


async def test_usage_events_older_than_12_months_are_deleted(db: Db) -> None:
    today = NOW.date()
    await add_usage_event(db, today, "sign_up")
    await add_usage_event(db, today - timedelta(days=365), "snippet_scored")
    await add_usage_event(db, today - timedelta(days=366))
    await add_usage_event(db, today - timedelta(days=500), "limit_reached")

    assert await prune_usage_events(PostgresPruneStore(db.pool), now=NOW) == 2

    async with db.pool.connection() as conn:
        cur = await conn.execute("SELECT day, event FROM usage_events ORDER BY day")
        rows = await cur.fetchall()
    assert rows == [(today - timedelta(days=365), "snippet_scored"), (today, "sign_up")]


async def test_job_deletes_usage_events_past_the_configured_retention(
    db: Db, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("USAGE_EVENT_RETENTION_DAYS", "30")
    get_settings.cache_clear()
    try:
        today = datetime.now(UTC).date()
        await add_usage_event(db, today - timedelta(days=1))
        await add_usage_event(db, today - timedelta(days=31))
        result = await delete_quiet_events({"pool": db.pool})
    finally:
        get_settings.cache_clear()
    assert result["usage_events_deleted"] == 1
    assert await db.one("SELECT count(*) FROM usage_events") == 1
