// Account export and erasure against a real Postgres (CI service, or the compose database),
// migrated by @unbiased/db. Skipped when DATABASE_URL is not set.
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// Load the app first: it extends zod with `.openapi()` before the shared schemas are built.
import { createApp } from '../src/app.js';
import { AccountExportSchema, RECENT_SIGN_IN_MAX_AGE_MS } from '../src/account/routes.js';
import { createPgAccountStore } from '../src/account/store.js';
import { connect, type Sql } from '../src/db.js';
import { as, bearerAuth } from './lists-fixtures.js';

const url = process.env.DATABASE_URL;

describe.skipIf(!url)('account export and erasure on Postgres', () => {
  let sql: Sql;
  let app: ReturnType<typeof createApp>;
  const run = randomUUID();
  const ayse = `ayse-${run}`;
  const mehmet = `mehmet-${run}`;
  const email = (id: string) => `${id}@örnek.example.org`;
  let sourceId: string;

  /** Rows, in any public table, with a text or JSON column that mentions `needle`. */
  async function mentions(needle: string): Promise<string[]> {
    const columns = await sql<{ table_name: string; column_name: string }[]>`
      select table_name, column_name from information_schema.columns
      where table_schema = 'public' and data_type in ('text', 'character varying', 'jsonb', 'json')`;
    const hits: string[] = [];
    for (const { table_name, column_name } of columns) {
      const [row] = await sql<{ n: number }[]>`
        select count(*)::int as n from ${sql(table_name)}
        where position(lower(${needle}) in lower(${sql(column_name)}::text)) > 0`;
      if (row!.n > 0) hits.push(`${table_name}.${column_name}`);
    }
    return hits;
  }

  async function seedReader(id: string) {
    await sql`insert into "user" (id, name, email, email_verified)
      values (${id}, ${'Ayşe Yılmaz ' + id}, ${email(id)}, true)`;
    await sql`insert into session (id, expires_at, token, ip_address, user_agent, user_id)
      values (${'s-' + id}, now() + interval '1 day', ${'t-' + id}, '203.0.113.7', 'Safari', ${id})`;
    await sql`insert into account (id, account_id, provider_id, user_id, id_token)
      values (${'a-' + id}, ${'apple-' + id}, 'apple', ${id}, ${'secret-token-' + id})`;
    const [article] = await sql<{ id: string }[]>`
      insert into articles (source_id, url, title, language, country, published_at)
      values (${sourceId}, ${`https://ornek.example.com.tr/${randomUUID()}`}, 'Meclis bütçeyi onayladı',
              'tr', 'TR', now()) returning id`;
    const [list] = await sql<{ id: string }[]>`
      insert into lists (user_id, name, is_default, share_token)
      values (${id}, 'Okuma listem', true, ${'share-' + id}) returning id`;
    await sql`insert into list_items (list_id, article_id, note)
      values (${list!.id}, ${article!.id}, ${'Not: ' + id})`;
    await sql`insert into user_settings (user_id, kind, data)
      values (${id}, 'axes', ${sql.json({ axes: ['economic'] })})`;
    await sql`insert into entitlements (user_id, plan_id, granted_by)
      values (${id}, 'gold', 'admin'), (${id}, 'diamond', 'revenuecat')`;
    await sql`insert into snippet_usage (user_id, month, words) values (${id}, '2026-12-01', 42)`;
    await sql`insert into feedback (user_id, text, app_version, platform, language)
      values (${id}, ${'Arama çalışmıyor, ' + id}, '0.9.0', 'ios', 'tr')`;
    await sql`insert into verification (id, identifier, value, expires_at)
      values (${'v-' + id}, ${'magic-link-' + run + id},
              ${JSON.stringify({ type: 'magic-link', email: email(id).toUpperCase() })},
              now() + interval '5 minutes')`;
  }

  beforeAll(async () => {
    sql = connect(url)!;
    const [source] = await sql<{ id: string }[]>`
      insert into sources (name, url, country, language)
      values ('Örnek Gazete', ${`https://ornek-${run}.example.com.tr`}, 'TR', 'tr') returning id`;
    sourceId = source!.id;
    await seedReader(ayse);
    await seedReader(mehmet);
    await sql`insert into user_sources (user_id, source_id) values (${ayse}, ${sourceId})`;
    app = createApp({
      version: 'test',
      checkDb: async () => 'ok',
      auth: bearerAuth(),
      account: createPgAccountStore(sql),
    });
  });

  afterAll(async () => {
    await sql`delete from "user" where id in ${sql([ayse, mehmet])}`;
    await sql`delete from verification where id in ${sql(['v-' + ayse, 'v-' + mehmet])}`;
    await sql`delete from sources where id = ${sourceId}`;
    await sql?.end({ timeout: 1 });
  });

  it("exports the reader's data without secrets", async () => {
    const res = await app.request('/me/export', { headers: as(ayse) });
    expect(res.status).toBe(200);
    const data = AccountExportSchema.parse(await res.json());
    expect(data.user).toMatchObject({ id: ayse, email: email(ayse), emailVerified: true });
    expect(data.signInMethods).toEqual([expect.objectContaining({ providerId: 'apple' })]);
    expect(data.sessions).toEqual([
      expect.objectContaining({ ipAddress: '203.0.113.7', userAgent: 'Safari' }),
    ]);
    expect(data.lists).toHaveLength(1);
    expect(data.lists[0]).toMatchObject({ name: 'Okuma listem', isDefault: true, shared: true });
    expect(data.lists[0]!.items).toEqual([
      expect.objectContaining({ title: 'Meclis bütçeyi onayladı', note: `Not: ${ayse}` }),
    ]);
    expect(data.settings).toEqual([
      expect.objectContaining({ kind: 'axes', data: { axes: ['economic'] } }),
    ]);
    expect(data.plans).toMatchObject([
      { plan: 'gold', grantedBy: 'admin', endsAt: null },
      { plan: 'diamond', grantedBy: 'revenuecat', endsAt: null },
    ]);
    expect(data.snippetUsage).toEqual([{ month: '2026-12', words: 42 }]);
    expect(data.ownSources).toEqual([expect.objectContaining({ name: 'Örnek Gazete' })]);
    expect(data.feedback).toEqual([
      expect.objectContaining({
        text: `Arama çalışmıyor, ${ayse}`,
        appVersion: '0.9.0',
        platform: 'ios',
        language: 'tr',
      }),
    ]);
    const text = JSON.stringify(data);
    expect(text).not.toContain('secret-token');
    expect(text).not.toContain(`t-${ayse}`); // session token
    expect(text).not.toContain(mehmet);
  });

  const erasuresSince = (since: Date) =>
    sql<Record<string, unknown>[]>`select * from account_erasures where erased_at >= ${since}`;

  it('keeps the account and logs nothing when the sign-in is stale', async () => {
    const since = new Date();
    const staleApp = createApp({
      version: 'test',
      checkDb: async () => 'ok',
      auth: bearerAuth(RECENT_SIGN_IN_MAX_AGE_MS + 60_000),
      account: createPgAccountStore(sql),
    });
    const res = await staleApp.request('/me', {
      method: 'DELETE',
      headers: as(ayse),
      body: JSON.stringify({ confirm: true }),
    });
    expect(res.status).toBe(403);
    expect(await mentions(ayse)).not.toEqual([]);
    expect(await erasuresSince(since)).toEqual([]);
  });

  it('erases all personal data of the reader and nothing of anyone else', async () => {
    expect(await mentions(ayse)).not.toEqual([]);
    const since = new Date(Date.now() - 1000);
    const res = await app.request('/me', {
      method: 'DELETE',
      headers: as(ayse),
      body: JSON.stringify({ confirm: true }),
    });
    expect(res.status).toBe(204);

    // The erasure is logged with its time and nothing that names the reader.
    const logged = await erasuresSince(since);
    expect(logged).toHaveLength(1);
    expect(Object.keys(logged[0]!).sort()).toEqual(['erased_at', 'id']);
    expect(JSON.stringify(logged)).not.toContain(ayse);

    // No row anywhere still names the reader by id or email (feedback.user_id and text included).
    expect(await mentions(ayse)).toEqual([]);
    const [sent] = await sql<{ n: number }[]>`
      select count(*)::int as n from feedback where user_id = ${ayse}`;
    expect(sent!.n).toBe(0);
    expect(await mentions(email(ayse))).toEqual([]);
    // The articles they saved are public news, not theirs: they stay.
    const [counted] = await sql<{ n: number }[]>`
      select count(*)::int as n from articles where source_id = ${sourceId}`;
    expect(counted!.n).toBe(2);
    // The source only they had added is no longer fetched.
    expect(await sql`select orphaned from sources where id = ${sourceId}`).toMatchObject([
      { orphaned: true },
    ]);
    // The other reader is untouched.
    const other = await app.request('/me/export', { headers: as(mehmet) });
    const data = AccountExportSchema.parse(await other.json());
    expect(data.lists[0]!.items).toHaveLength(1);
    expect(data.feedback).toHaveLength(1);
    const [pending] = await sql<{ v: number }[]>`
      select count(*)::int as v from verification where id = ${'v-' + mehmet}`;
    expect(pending!.v).toBe(1);
  });
});
