// Sign-in against a real Postgres migrated by @unbiased/db, through the Drizzle adapter as in
// server.ts: checks the auth tables match what Better Auth writes. Skipped without DATABASE_URL.
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// Load the app first: it extends zod with `.openapi()` before the shared schemas are built.
import { createApp } from '../src/app.js';
import { account, session, user, verification } from '@unbiased/db';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { drizzle } from 'drizzle-orm/postgres-js';

import { createAuth, requireUser, type MagicLinkEmail } from '../src/auth.js';
import { connect, type Sql } from '../src/db.js';

const url = process.env.DATABASE_URL;

describe.skipIf(!url)('auth on Postgres', () => {
  let sql: Sql;
  let app: ReturnType<typeof createApp>;
  const sent: MagicLinkEmail[] = [];
  const email = `okur-${randomUUID()}@example.org`;

  beforeAll(() => {
    sql = connect(url)!;
    const { service } = createAuth({
      config: {
        secret: 'test-secret-that-is-long-enough-for-better-auth',
        apiUrl: 'http://api.test/api',
        magicLink: { smtpUrl: 'smtp://unused', from: 'noreply@example.org' },
      },
      database: drizzleAdapter(drizzle(sql), {
        provider: 'pg',
        schema: { user, session, account, verification },
      }),
      sendMagicLink: async (message) => {
        sent.push(message);
      },
    });
    app = createApp({ version: 'test', checkDb: async () => 'ok', auth: service });
    app.get('/me', requireUser, (c) => c.json({ email: c.get('user')?.email }));
  });

  afterAll(async () => {
    await sql`delete from "user" where email = ${email}`;
    await sql?.end({ timeout: 1 });
  });

  it('signs in with a magic link, stores the user and session, and passes requireUser', async () => {
    const ask = await app.request('http://api.test/auth/sign-in/magic-link', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    expect(ask.status).toBe(200);
    const link = new URL(sent.at(-1)!.url);
    const verify = await app.request(`http://api.test/auth/magic-link/verify${link.search}`);
    const cookie = verify.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');

    const me = await app.request('/me', { headers: { cookie } });
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({ email });

    const [row] = await sql<{ email_verified: boolean; sessions: number; new_account: boolean }[]>`
      select u.email_verified, count(s.id)::int as sessions, bool_and(s.new_account) as new_account
      from "user" u left join session s on s.user_id = u.id
      where u.email = ${email} group by u.id`;
    expect(row).toEqual({ email_verified: true, sessions: 1, new_account: true });
  });

  it('deletes the sessions with their user', async () => {
    await sql`delete from "user" where email = ${email}`;
    const rows = await sql<{ n: number }[]>`
      select count(*)::int as n from session s
      where not exists (select 1 from "user" u where u.id = s.user_id)`;
    expect(rows[0]?.n).toBe(0);
  });
});
