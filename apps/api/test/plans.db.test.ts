// Plans, entitlements and the admin routes over them, against a real Postgres migrated by
// @unbiased/db. Skipped when DATABASE_URL is not set.
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// Load the app first: it extends zod with `.openapi()` before the shared schemas are built.
import { createApp } from '../src/app.js';
import { createPgAdminStore } from '../src/admin-store.js';
import { connect, type Sql } from '../src/db.js';
import { createPgPlanStore, type PlanStore } from '../src/plans/store.js';

const url = process.env.DATABASE_URL;
const TOKEN = 'test-admin-token-0123456789abcdef';

describe.skipIf(!url)('plans on Postgres', () => {
  let db: Sql;
  let sql: Sql;
  let plans: PlanStore;
  let app: ReturnType<typeof createApp>;
  const reader = `ayse-${randomUUID()}`;
  const email = `${reader}@example.org`;
  const sourceId = randomUUID();
  // These tests change the plans' limits. Test files share one database and run at the same time,
  // so they change a copy of the table that only `sql` sees, ahead of the real one.
  const schema = `plans_${randomUUID().replaceAll('-', '')}`;
  const withOwnPlans = () => {
    const own = new URL(url!);
    own.searchParams.set('search_path', `${schema},public`);
    return connect(own.href)!;
  };

  const call = (method: string, path: string, body?: unknown, token = TOKEN) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const reset = () => sql`
    update plans set snippet_words_per_month = v.words, custom_sources = v.own, all_sources = v.every
    from (values ('free', 100, 0, false), ('gold', 1000, 0, true), ('diamond', 5000, 5, true))
      as v (id, words, own, every)
    where plans.id = v.id`;

  beforeAll(async () => {
    db = connect(url)!;
    await db`create schema ${db(schema)}`;
    await db`create table ${db(schema)}.plans (like public.plans including all)`;
    await db`insert into ${db(schema)}.plans select * from public.plans`;
    sql = withOwnPlans();
    plans = createPgPlanStore(sql);
    await sql`insert into "user" (id, name, email) values (${reader}, 'Ayşe', ${email})`;
    await sql`insert into sources (id, name, url, country, language)
      values (${sourceId}, 'Örnek Gazete', ${`https://${sourceId}.example.com.tr/`}, 'TR', 'tr')`;
    app = createApp({
      version: 'test',
      checkDb: async () => 'ok',
      plans,
      admin: {
        token: TOKEN,
        store: createPgAdminStore(sql),
        envBudgetUsd: null,
        geminiBudgetShare: 0.5,
        providers: { anthropic: false, gemini: false },
        rateLimit: { limit: 1000 },
      },
    });
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`delete from "user" where id = ${reader}`;
    await sql`delete from sources where id = ${sourceId}`;
    await sql.end({ timeout: 1 });
    await db`drop schema ${db(schema)} cascade`;
    await db.end({ timeout: 1 });
  });

  it('starts with the three plans and their limits', async () => {
    await reset();
    const res = await call('GET', '/admin/plans');
    expect(await res.json()).toEqual({
      plans: [
        { id: 'free', snippetWordsPerMonth: 100, customSources: 0, allSources: false },
        { id: 'gold', snippetWordsPerMonth: 1000, customSources: 0, allSources: true },
        { id: 'diamond', snippetWordsPerMonth: 5000, customSources: 5, allSources: true },
      ],
    });
  });

  it('changes one limit and keeps the others, zero included', async () => {
    await reset();
    await call('POST', '/admin/plans', { id: 'diamond', customSources: 0 });
    await call('POST', '/admin/plans', { id: 'free', snippetWordsPerMonth: 250 });
    const [free, , diamond] = await plans.list();
    expect(free).toMatchObject({ snippetWordsPerMonth: 250, allSources: false });
    expect(diamond).toMatchObject({ snippetWordsPerMonth: 5000, customSources: 0 });
    // The other test files' readers keep their places.
    expect(await db`select custom_sources from plans where id = 'diamond'`).toEqual([
      { custom_sources: 5 },
    ]);
    for (const bad of [
      { id: 'platinum' },
      { id: 'free', snippetWordsPerMonth: -1 },
      { id: 'free', customSources: 1.5 },
    ]) {
      expect((await call('POST', '/admin/plans', bad)).status).toBe(400);
    }
  });

  it('gives a reader a plan by email until it ends or is taken back', async () => {
    const planOf = async () => (await plans.forUser(reader)).id;
    expect(await planOf()).toBe('free');
    expect((await plans.forUser(null)).id).toBe('free');

    const given = await call('POST', '/admin/plan-readers', {
      email: email.toUpperCase(),
      plan: 'gold',
    });
    const { readers } = (await given.json()) as { readers: { email: string }[] };
    expect(readers.find((r) => r.email === email)).toEqual({
      email: email,
      plan: 'gold',
      grantedBy: 'admin',
      endsAt: null,
    });
    expect(await planOf()).toBe('gold');

    await plans.grant({ email: email, plan: 'diamond', endsAt: '2020-01-01T00:00:00.000Z' });
    expect(await planOf()).toBe('free');
    expect((await plans.readers()).some((r) => r.email === email)).toBe(false);

    await plans.grant({ email: email, plan: 'diamond', endsAt: '2999-01-01T00:00:00.000Z' });
    expect(await planOf()).toBe('diamond');
    await plans.grant({ email: email, plan: 'free' });
    expect(await planOf()).toBe('free');
  });

  it('counts words per month up to the plan, also after an upgrade mid-month', async () => {
    await reset();
    const december = new Date('2026-12-21T22:00:00Z');
    const used = async (now = december) => (await plans.usage(reader, now)).snippetWords;
    expect(await used()).toEqual({ used: 0, limit: 100, resetsAt: '2027-01-01T00:00:00.000Z' });
    expect(await plans.reserveWords(reader, 101, december)).toBeNull();
    expect(await plans.reserveWords(reader, 60, december)).toBeTypeOf('function');
    expect(await plans.reserveWords(reader, 41, december)).toBeNull();
    const giveBack = await plans.reserveWords(reader, 40, december);
    expect((await used()).used).toBe(100);
    expect(await plans.reserveWords(reader, 1, december)).toBeNull();
    await giveBack!();
    expect((await used()).used).toBe(60);

    await plans.grant({ email, plan: 'gold' });
    expect(await plans.reserveWords(reader, 900, december)).toBeTypeOf('function');
    expect(await used()).toMatchObject({ used: 960, limit: 1000 });
    await plans.grant({ email, plan: 'free' });
    expect(await plans.reserveWords(reader, 1, december)).toBeNull();

    const january = new Date('2027-01-01T00:00:00Z');
    expect((await used(january)).used).toBe(0);
    expect(await plans.reserveWords(reader, 100, january)).toBeTypeOf('function');
  });

  it('says whether the reader has a store subscription that has not ended', async () => {
    const store = async () => (await plans.usage(reader)).storeSubscription;
    expect(await store()).toBe(false);
    await plans.grant({ email, plan: 'gold' });
    expect(await store()).toBe(false);
    await plans.setPurchase(reader, { plan: 'gold', endsAt: new Date(Date.now() + 86_400_000) });
    expect(await store()).toBe(true);
    await plans.setPurchase(reader, { plan: 'gold', endsAt: new Date(Date.now() - 1000) });
    expect(await store()).toBe(false);
    await plans.setPurchase(reader, null);
    await plans.grant({ email, plan: 'free' });
  });

  it('never lets requests at the same time go over the limit together', async () => {
    await reset();
    const now = new Date('2027-03-05T00:00:00Z');
    const results = await Promise.all(
      Array.from({ length: 8 }, () => plans.reserveWords(reader, 30, now)),
    );
    expect(results.filter(Boolean)).toHaveLength(3);
    expect((await plans.usage(reader, now)).snippetWords.used).toBe(90);
  });

  it('answers 404 for an email without an account and 401 without the token', async () => {
    const body = { email: 'nobody@example.org', plan: 'gold' };
    expect((await call('POST', '/admin/plan-readers', body)).status).toBe(404);
    expect((await call('POST', '/admin/plan-readers', body, 'wrong')).status).toBe(401);
    expect((await call('GET', '/admin/plan-readers', undefined, 'wrong')).status).toBe(401);
    expect((await call('GET', '/admin/plans', undefined, 'wrong')).status).toBe(401);
    expect((await call('POST', '/admin/plans', { id: 'free' }, 'wrong')).status).toBe(401);
  });

  it('puts an outlet on the free list and takes it off', async () => {
    const listed = async () =>
      (await createPgAdminStore(sql).listSources()).find((s) => s.id === sourceId)?.inFreePlan;
    expect(await listed()).toBe(false);
    const set = (inFreePlan: boolean) =>
      call('POST', '/admin/sources/free-plan', { ids: [sourceId], inFreePlan });
    expect(await (await set(true)).json()).toEqual({ updated: 1 });
    expect(await listed()).toBe(true);
    await set(false);
    expect(await listed()).toBe(false);
  });
});
