// Readers' own sources and the places their plan gives, against a real Postgres migrated by
// @unbiased/db. Skipped when DATABASE_URL is not set.
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// Load the app first: it extends zod with `.openapi()` before the shared schemas are built.
import { createApp } from '../src/app.js';
import { createPgAdminStore } from '../src/admin-store.js';
import { connect, type Sql } from '../src/db.js';
import { createPgPlanStore, type PlanStore } from '../src/plans/store.js';
import { createPgSourceStore } from '../src/sources/store.js';
import { as, bearerAuth } from './lists-fixtures.js';
import { NO_AUTH_METHODS, PlanUsageSchema, type Source } from '@unbiased/shared';

const url = process.env.DATABASE_URL;

describe.skipIf(!url)('own sources on Postgres', () => {
  let sql: Sql;
  let plans: PlanStore;
  let app: ReturnType<typeof createApp>;
  const run = randomUUID().slice(0, 8);
  const [ayse, bora] = [`ayse-${run}`, `bora-${run}`];
  const emailOf = (id: string) => `${id}@example.org`;
  const site = (n: number) => `https://gazete${n}-${run}.example.com.tr/`;

  const add = (reader: string | null, n: number) =>
    app.request('/sources', {
      method: 'POST',
      headers: reader ? as(reader) : { 'content-type': 'application/json' },
      body: JSON.stringify({ url: `${site(n)}rss`, country: 'TR', language: 'tr' }),
    });
  const added = async (reader: string, n: number) => {
    const res = await add(reader, n);
    expect([200, 201]).toContain(res.status);
    return (await res.json()) as Source;
  };
  const refused = async (res: Response) => [
    res.status,
    ((await res.json()) as { error: string }).error,
  ];
  const remove = async (reader: string, id: string) => {
    const res = await app.request(`/me/sources/${id}`, { method: 'DELETE', headers: as(reader) });
    expect(res.status).toBe(200);
    return PlanUsageSchema.parse(await res.json()).customSources;
  };
  const listed = async (reader: string | null) => {
    const res = await app.request('/sources?country=TR', reader ? { headers: as(reader) } : {});
    return ((await res.json()) as { sources: Source[] }).sources.filter((s) => s.url.includes(run));
  };
  /** Whether the worker fetches it: the condition of `list_sources` in worker/store.py. */
  const fetched = async (id: string) =>
    (
      await sql<{ fetched: boolean }[]>`
        select active and not orphaned as fetched from sources where id = ${id}`
    )[0]?.fetched;

  beforeAll(async () => {
    sql = connect(url)!;
    plans = createPgPlanStore(sql);
    for (const id of [ayse, bora]) {
      await sql`insert into "user" (id, name, email) values (${id}, 'Okur', ${emailOf(id)})`;
    }
    app = createApp({
      version: 'test',
      checkDb: async () => 'ok',
      auth: { ...bearerAuth(), methods: { ...NO_AUTH_METHODS, emailLink: true } },
      plans,
      sources: createPgSourceStore(sql),
      sourcesRateLimit: { limit: 1000 },
      fetchPage: async (pageUrl) => ({
        url: pageUrl,
        contentType: 'application/rss+xml',
        body: `<rss version="2.0"><channel><title>Örnek Gazete</title><link>${pageUrl.replace(
          'rss',
          '',
        )}</link></channel></rss>`,
      }),
    });
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`delete from "user" where id = any(${[ayse, bora]})`;
    await sql`delete from sources where url like ${`%${run}%`}`;
    await sql.end({ timeout: 1 });
  });

  it('needs an account and a plan with places for own sources', async () => {
    expect(await refused(await add(null, 1))).toEqual([401, 'account_required']);
    expect(await refused(await add(ayse, 1))).toEqual([403, 'plan_limit_reached']);
    expect((await app.request(`/me/sources/${randomUUID()}`, { method: 'DELETE' })).status).toBe(
      401,
    );
  });

  it('stops at the limit, and removing a source frees its place', async () => {
    await plans.grant({ email: emailOf(ayse), plan: 'diamond' });
    const own: Source[] = [];
    for (const n of [1, 2, 3, 4, 5]) own.push(await added(ayse, n));
    expect(await refused(await add(ayse, 6))).toEqual([403, 'plan_limit_reached']);
    // The refused one was not stored, so nothing fetches it.
    expect(await sql`select 1 from sources where url = ${site(6)}`).toHaveLength(0);
    // Adding one again takes no second place, even with none left.
    expect((await added(ayse, 1)).id).toBe(own[0]!.id);

    expect(await remove(ayse, own[0]!.id)).toEqual({ used: 4, limit: 5 });
    expect(await remove(ayse, own[0]!.id)).toEqual({ used: 4, limit: 5 });
    expect(await fetched(own[0]!.id)).toBe(false);
    await added(ayse, 6);

    // Only the reader who added them sees them.
    expect(await listed(ayse)).toHaveLength(5);
    expect(await listed(bora)).toEqual([]);
    expect(await listed(null)).toEqual([]);
  });

  it('keeps the oldest after a change to a smaller plan and locks the rest', async () => {
    await sql`insert into sources (name, url, country, language, is_curated)
      values ('Seçilmiş', ${`https://curated-${run}.example.com.tr/`}, 'TR', 'tr', true)`;
    await plans.grant({ email: emailOf(ayse), plan: 'gold' });
    const access = await plans.outlets(ayse);
    expect(access).toMatchObject({ allCurated: true, ownIds: [] });
    expect(access.overLimitIds).toHaveLength(5);
    const list = await listed(ayse);
    expect(list.filter((s) => s.locked)).toHaveLength(5);
    expect(list.find((s) => s.isCurated)?.locked).toBe(false);
  });

  it('never gives one place to two sources added at the same time', async () => {
    await plans.grant({ email: emailOf(bora), plan: 'diamond' });
    const results = await Promise.all([11, 12, 13, 14, 15, 16, 17].map((n) => add(bora, n)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(5);
    expect(results.filter((r) => r.status === 403)).toHaveLength(2);
    // Whatever was stored for a refused request is not fetched.
    const [row] = await sql<{ count: number }[]>`
      select count(*)::int as count from sources
      where url like ${`%gazete1_-${run}%`} and active and not orphaned`;
    expect(row!.count).toBe(5);
  });

  it('keeps fetching a source another reader still has, and stops with the last one', async () => {
    await plans.grant({ email: emailOf(ayse), plan: 'diamond' });
    const { ownIds } = await plans.outlets(bora);
    const shared = ownIds[0]!;
    const [first] = await plans.outlets(ayse).then((o) => o.ownIds);
    await remove(ayse, first!);
    expect(await plans.claimSource(ayse, shared)).toBe(true);
    await remove(ayse, shared);
    expect(await fetched(shared)).toBe(true);
    await remove(bora, shared);
    expect(await fetched(shared)).toBe(false);
  });

  it('leaves a source fetched when one reader removes it while another adds it', async () => {
    for (const id of [ayse, bora]) await plans.grant({ email: emailOf(id), plan: 'diamond' });
    await sql`delete from user_sources where user_id = any(${[ayse, bora]})`;
    const { id } = await added(ayse, 21);
    let [owner, other] = [ayse, bora];
    for (let round = 0; round < 40; round++) {
      await Promise.all([plans.releaseSource(owner, id), plans.claimSource(other, id)]);
      expect(await fetched(id)).toBe(true);
      [owner, other] = [other, owner];
    }
  });

  it('keeps a source off that an admin switched off, also when it is added again', async () => {
    const { id } = await added(ayse, 22);
    await sql`update sources set active = false where id = ${id}`;
    const listed = async () =>
      (await createPgAdminStore(sql).listSources()).find((s) => s.id === id);
    await remove(ayse, id);
    expect(await listed()).toMatchObject({ active: false, orphaned: true });
    await added(ayse, 22);
    expect(await listed()).toMatchObject({ active: false, orphaned: false });
    expect(await fetched(id)).toBe(false);
    await sql`update sources set active = true where id = ${id}`;
    expect(await fetched(id)).toBe(true);
  });
});
