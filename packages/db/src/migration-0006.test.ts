// Integration test for the data step of migration 0006 (sources.feed_url unique index).
// CI migrates its database before the tests run, so this builds a throwaway database,
// migrates it to 0005, seeds duplicate feeds, then applies 0006.
// Skipped when DATABASE_URL is not set.
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

import { createDb } from './client.ts';
import { migrationsFolder } from './migrate.ts';

const url = process.env.DATABASE_URL;

interface JournalEntry {
  idx: number;
  tag: string;
}

/** Copies the migrations up to and including `lastTag` into a new folder drizzle can read. */
function migrationsUpTo(lastTag: string): string {
  const journal = JSON.parse(readFileSync(join(migrationsFolder, 'meta', '_journal.json'), 'utf8'));
  const entries: JournalEntry[] = journal.entries;
  const last = entries.findIndex((e) => e.tag === lastTag);
  assert.ok(last >= 0, `migration ${lastTag} not found`);
  const kept = entries.slice(0, last + 1);
  const dir = mkdtempSync(join(tmpdir(), 'migrations-'));
  mkdirSync(join(dir, 'meta'));
  writeFileSync(join(dir, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries: kept }));
  for (const e of kept)
    copyFileSync(join(migrationsFolder, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
  return dir;
}

async function applyMigrations(dbUrl: string, folder: string): Promise<void> {
  const { db, close } = createDb(dbUrl, { max: 1 });
  try {
    await migrate(db, { migrationsFolder: folder });
  } finally {
    await close();
  }
}

// Fixed ids so the expected survivor of each feed is easy to read and the id tie-break is testable.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const FEED_MIXED = 'https://haber.example.com.tr/rss';
const FEED_UNCURATED = 'https://gundem.example.com.tr/rss';
const FEED_TIE = 'https://tie.example.com/feed';
const FEED_UNIQUE = 'https://unique.example.eu/feed';

// [id, name, feed_url, is_curated, created_at]
const SOURCES: [string, string, string | null, boolean, string][] = [
  // Mixed feed: curated beats age; among curated the oldest wins.
  [id(1), 'Eski Gazete (curated değil)', FEED_MIXED, false, '2020-01-01T00:00:00Z'],
  [id(2), 'Yeni Gazete (curated)', FEED_MIXED, true, '2025-01-01T00:00:00Z'],
  [id(3), 'Orta Gazete (curated)', FEED_MIXED, true, '2023-01-01T00:00:00Z'],
  // No curated source: the oldest wins.
  [id(4), 'Gündem Yeni', FEED_UNCURATED, false, '2024-06-01T00:00:00Z'],
  [id(5), 'Gündem Eski', FEED_UNCURATED, false, '2021-06-01T00:00:00Z'],
  // Same curation and age: the lowest id wins.
  [id(7), 'Tie B', FEED_TIE, false, '2022-01-01T00:00:00Z'],
  [id(6), 'Tie A', FEED_TIE, false, '2022-01-01T00:00:00Z'],
  // A feed used once, and sources without a feed, are untouched.
  [id(8), 'Unique', FEED_UNIQUE, false, '2022-01-01T00:00:00Z'],
  [id(9), 'No feed 1', null, false, '2020-01-01T00:00:00Z'],
  [id(10), 'No feed 2', null, true, '2020-01-01T00:00:00Z'],
];

const EXPECTED_FEEDS: Record<string, string | null> = {
  [id(1)]: null,
  [id(2)]: null,
  [id(3)]: FEED_MIXED,
  [id(4)]: null,
  [id(5)]: FEED_UNCURATED,
  [id(6)]: FEED_TIE,
  [id(7)]: null,
  [id(8)]: FEED_UNIQUE,
  [id(9)]: null,
  [id(10)]: null,
};

describe('migration 0006 feed_url dedupe', { skip: url ? false : 'DATABASE_URL not set' }, () => {
  const dbName = `unbiased_mig0006_${process.pid}_${Date.now()}`;
  let admin: postgres.Sql;
  let testUrl: string;
  let sql: postgres.Sql;
  let partialFolder: string;

  before(async () => {
    admin = postgres(url!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE "${dbName}"`);
    const u = new URL(url!);
    u.pathname = `/${dbName}`;
    testUrl = u.toString();

    partialFolder = migrationsUpTo('0005_raw_items_extract_retry');
    await applyMigrations(testUrl, partialFolder);

    sql = postgres(testUrl, { max: 1, onnotice: () => {} });
    for (const [sid, name, feedUrl, isCurated, createdAt] of SOURCES) {
      await sql`
        INSERT INTO sources (id, name, url, country, language, feed_url, is_curated, created_at)
        VALUES (${sid}, ${name}, ${`https://site-${sid}.example.com.tr/`}, 'TR', 'tr',
                ${feedUrl}, ${isCurated}, ${createdAt})`;
    }
    await sql`
      INSERT INTO bias_axes (id, name, description, negative_pole, positive_pole)
      VALUES ('economic', '{"en":"Economic","tr":"Ekonomik"}', '{}', '{}', '{}')`;
    // One article with a score on every source, including the ones that lose their feed.
    for (const [sid] of SOURCES) {
      const [article] = await sql<{ id: string }[]>`
        INSERT INTO articles (source_id, url, title, language, country, published_at)
        VALUES (${sid}, ${`https://site-${sid}.example.com.tr/haber`},
                'Merkez Bankası faiz kararını açıkladı', 'tr', 'TR', '2026-12-01T09:00:00+03:00')
        RETURNING id`;
      await sql`
        INSERT INTO article_scores (article_id, axis_id, scorer_version, value, confidence)
        VALUES (${article!.id}, 'economic', 'test@1', 0.1, 0.5)`;
    }

    // The unique index must not exist yet, or the seed above would have failed.
    await sql.end();
    await applyMigrations(testUrl, migrationsFolder);
    sql = postgres(testUrl, { max: 1, onnotice: () => {} });
  });

  after(async () => {
    await sql?.end();
    if (partialFolder) rmSync(partialFolder, { recursive: true, force: true });
    if (admin) {
      await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.end();
    }
  });

  it('keeps each feed on the curated, then oldest, then lowest-id source', async () => {
    const rows = await sql<{ id: string; feed_url: string | null }[]>`
      SELECT id, feed_url FROM sources ORDER BY id`;
    assert.deepEqual(Object.fromEntries(rows.map((r) => [r.id, r.feed_url])), EXPECTED_FEEDS);
  });

  it('retains every source, article and score', async () => {
    const [counts] = await sql<{ sources: number; articles: number; scores: number }[]>`
      SELECT (SELECT count(*)::int FROM sources) AS sources,
             (SELECT count(*)::int FROM articles) AS articles,
             (SELECT count(*)::int FROM article_scores) AS scores`;
    assert.deepEqual(counts, {
      sources: SOURCES.length,
      articles: SOURCES.length,
      scores: SOURCES.length,
    });
  });

  it('creates the unique index', async () => {
    const idx = await sql`SELECT indexdef FROM pg_indexes WHERE indexname = 'sources_feed_url_key'`;
    assert.match(String(idx[0]?.indexdef), /UNIQUE INDEX .* \(feed_url\)/);
  });
});
