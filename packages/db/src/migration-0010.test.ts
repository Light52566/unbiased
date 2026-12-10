// Integration test for migration 0010 (llm_spend): on a throwaway database migrated from
// scratch, the table keeps one total per UTC day that the worker adds to atomically.
// Skipped when DATABASE_URL is not set.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

import { createDb } from './client.ts';
import { migrationsFolder } from './migrate.ts';

const url = process.env.DATABASE_URL;

describe('migration 0010 llm_spend', { skip: url ? false : 'DATABASE_URL not set' }, () => {
  const dbName = `unbiased_mig0010_${process.pid}_${Date.now()}`;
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

  // The statement the worker runs after each LLM call (worker.budget.PostgresSpendLedger).
  const add = (day: string, usd: number) => sql`
    INSERT INTO llm_spend (day, usd) VALUES (${day}, ${usd}) ON CONFLICT (day)
    DO UPDATE SET usd = llm_spend.usd + EXCLUDED.usd, updated_at = now()`;

  it('sums the cost per day', async () => {
    await add('2026-12-09', 0.006);
    await add('2026-12-09', 0.0045);
    await add('2026-12-10', 0.001);
    const rows = await sql<{ day: string; usd: string }[]>`
      SELECT day::text, usd::text FROM llm_spend ORDER BY day`;
    assert.deepEqual(
      rows.map((r) => [r.day, r.usd]),
      [
        ['2026-12-09', '0.010500'],
        ['2026-12-10', '0.001000'],
      ],
    );
  });

  it('rejects a negative total', async () => {
    await assert.rejects(add('2026-12-11', -1), /llm_spend_usd_check/);
  });
});
