// Turning sign-in on must not change how the API's shared Postgres client reads dates.
// drizzle's postgres-js driver replaces a client's date parsers with pass-throughs, so when
// better-auth was handed the shared client, the feed got strings for timestamps and failed
// with `first_seen_at.toISOString is not a function`. Postgres.js connects lazily, so no
// database is needed here; auth-db.db.test.ts checks the same against a real one.
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, describe, expect, it } from 'vitest';
import { connectAuthDb } from '../src/auth-db.js';
import { connect, type Sql } from '../src/db.js';

const url = 'postgres://unbiased:unused@127.0.0.1:1/unbiased';
const TIMESTAMPTZ = '1184';
const parse = (sql: Sql) => sql.options.parsers[TIMESTAMPTZ]!('2026-12-21 22:53:00+00');

describe('connectAuthDb', () => {
  const clients: Sql[] = [];
  afterAll(() => Promise.all(clients.map((c) => c.end({ timeout: 0 }))));

  it('leaves the shared client parsing timestamps as Dates', () => {
    const sql = connect(url)!;
    clients.push(sql);
    const auth = connectAuthDb(url);
    clients.push(auth.$client);
    expect(parse(sql)).toBeInstanceOf(Date);
    expect(auth.$client).not.toBe(sql);
  });

  it('is needed: drizzle on the shared client would turn its timestamps into strings', () => {
    const sql = connect(url)!;
    clients.push(sql);
    drizzle(sql);
    expect(typeof parse(sql)).toBe('string');
  });
});
