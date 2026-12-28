// The worker heartbeat check against a real Postgres (CI service, or the compose database),
// migrated by @unbiased/db. Skipped when DATABASE_URL is not set.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, makeWorkerCheck, type Sql } from '../src/db.js';

const url = process.env.DATABASE_URL;
const THIRTY_MINUTES = 30 * 60_000;

describe.skipIf(!url)('worker heartbeat check on Postgres', () => {
  let sql: Sql;

  beforeAll(async () => {
    sql = connect(url)!;
    await sql`delete from worker_heartbeats`;
  });

  afterAll(async () => {
    await sql`delete from worker_heartbeats`;
    await sql.end({ timeout: 1 });
  });

  it('reports never_run on a fresh install, stale for an old run, ok for a recent one', async () => {
    const check = makeWorkerCheck(sql, THIRTY_MINUTES);
    expect(await check()).toBe('never_run');

    await sql`insert into worker_heartbeats (job, finished_at)
      values ('fetch_feeds', now() - interval '2 hours')`;
    expect(await check()).toBe('stale');

    // The newest job counts.
    await sql`insert into worker_heartbeats (job, finished_at)
      values ('other_job', now() - interval '1 minute')`;
    expect(await check()).toBe('ok');
  });
});
