// The shared client still reads timestamps as Dates once the auth database is set up, against
// a real Postgres. Skipped when DATABASE_URL is not set. See auth-db.test.ts for why.
import { afterAll, describe, expect, it } from 'vitest';
import { connectAuthDb } from '../src/auth-db.js';
import { connect, type Sql } from '../src/db.js';

const url = process.env.DATABASE_URL;

describe.skipIf(!url)('connectAuthDb on Postgres', () => {
  const clients: Sql[] = [];
  afterAll(() => Promise.all(clients.map((c) => c.end({ timeout: 5 }))));

  it('the shared client still returns Dates for timestamptz', async () => {
    const sql = connect(url)!;
    clients.push(sql);
    const auth = connectAuthDb(url!);
    clients.push(auth.$client);
    await auth.$client`select 1`;
    const [row] = await sql<{ at: unknown }[]>`select now() as at`;
    expect(row!.at).toBeInstanceOf(Date);
  });
});
