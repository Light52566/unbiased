// Integration test for migration 0009 (article_scores_latest_blend_idx): on a throwaway
// database migrated from scratch, the index exists and serves the latest-blend read.
// Skipped when DATABASE_URL is not set.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

import { createDb } from './client.ts';
import { migrationsFolder } from './migrate.ts';

const url = process.env.DATABASE_URL;

describe(
  'migration 0009 latest-blend index',
  { skip: url ? false : 'DATABASE_URL not set' },
  () => {
    const dbName = `unbiased_mig0009_${process.pid}_${Date.now()}`;
    let admin: postgres.Sql;
    let sql: postgres.Sql;

    before(async () => {
      admin = postgres(url!, { max: 1, onnotice: () => {} });
      await admin.unsafe(`CREATE DATABASE "${dbName}"`);
      const u = new URL(url!);
      u.pathname = `/${dbName}`;
      const { db, close } = createDb(u.toString(), { max: 1 });
      try {
        await migrate(db, { migrationsFolder });
      } finally {
        await close();
      }
      sql = postgres(u.toString(), { max: 1, onnotice: () => {} });
    });

    after(async () => {
      await sql?.end();
      if (admin) {
        await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
        await admin.end();
      }
    });

    it('creates a partial index on blend rows, newest first', async () => {
      const [idx] = await sql<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes WHERE indexname = 'article_scores_latest_blend_idx'`;
      assert.match(
        String(idx?.indexdef),
        /\(article_id, axis_id, created_at DESC, scorer_version DESC\) WHERE \(scorer_version ~~ 'blend@%'::text\)/,
      );
    });

    it('serves the latest blend for one (article, axis) without a sort', async () => {
      // The probe the axis-range filter runs per article. Seq and bitmap scans are off so the
      // empty table does not make a full scan look cheapest; the planner then picks between
      // this index (already ordered) and the primary key plus a sort.
      const plan = await sql.begin(async (tx) => {
        await tx`SET LOCAL enable_seqscan = off`;
        await tx`SET LOCAL enable_bitmapscan = off`;
        const rows = await tx<{ 'QUERY PLAN': string }[]>`
        EXPLAIN SELECT DISTINCT ON (article_id, axis_id) * FROM article_scores
        WHERE scorer_version LIKE 'blend@%'
          AND article_id = '00000000-0000-4000-8000-000000000001' AND axis_id = 'economic'
        ORDER BY article_id, axis_id, created_at DESC, scorer_version DESC`;
        return rows.map((r) => r['QUERY PLAN']).join('\n');
      });
      assert.match(plan, /article_scores_latest_blend_idx/);
      assert.doesNotMatch(plan, /Sort/);
    });
  },
);
