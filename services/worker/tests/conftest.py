"""Postgres fixtures.

Tests that need Postgres get a throwaway database built from the Drizzle migrations in
packages/db/drizzle (the single source of truth for tables). They are skipped when
DATABASE_URL is not set; CI sets it to its pgvector service.
"""

import json
import os
import uuid
from collections.abc import AsyncIterator, Iterator
from pathlib import Path
from typing import Any

import psycopg
import pytest
from psycopg import sql
from psycopg.conninfo import make_conninfo
from psycopg_pool import AsyncConnectionPool

MIGRATIONS = Path(__file__).resolve().parents[3] / "packages" / "db" / "drizzle"


def migration_statements() -> Iterator[str]:
    """Statements of every Drizzle migration, in journal order."""
    journal = json.loads((MIGRATIONS / "meta" / "_journal.json").read_text())
    for entry in journal["entries"]:
        text = (MIGRATIONS / f"{entry['tag']}.sql").read_text()
        for statement in text.split("--> statement-breakpoint"):
            if statement.strip():
                yield statement


@pytest.fixture(scope="session")
def database_url() -> Iterator[str]:
    url = os.environ.get("DATABASE_URL")
    if not url:
        pytest.skip("DATABASE_URL not set")
    name = f"worker_test_{uuid.uuid4().hex[:12]}"
    with psycopg.connect(url, autocommit=True) as admin:
        admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
    test_url = make_conninfo(url, dbname=name)
    try:
        with psycopg.connect(test_url, autocommit=True) as conn:
            for statement in migration_statements():
                conn.execute(statement.encode())
        yield test_url
    finally:
        with psycopg.connect(url, autocommit=True) as admin:
            admin.execute(
                sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(sql.Identifier(name))
            )


@pytest.fixture
async def pg_pool(database_url: str) -> AsyncIterator[AsyncConnectionPool[Any]]:
    """A pool on an empty schema.

    Every test starts without sources and without LLM spend, usage or admin control
    rows, so no test depends on what an earlier one left behind.
    """
    pool: AsyncConnectionPool[Any] = AsyncConnectionPool(database_url, max_size=4, open=False)
    await pool.open()
    async with pool.connection() as conn:
        await conn.execute(
            "TRUNCATE sources, llm_spend, llm_usage, llm_purpose_usage, llm_control,"
            " custom_source_usage, llm_batches CASCADE"
        )
    try:
        yield pool
    finally:
        await pool.close()
