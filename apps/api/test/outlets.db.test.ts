// Which outlets each plan sees, against a real Postgres migrated by @unbiased/db.
// Skipped when DATABASE_URL is not set.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// Load the app first: it extends zod with `.openapi()` before the shared schemas are built.
import { createApp } from '../src/app.js';
import { makeGetArticle } from '../src/articles.js';
import { connect, type Sql } from '../src/db.js';
import { makeGetEvent, makeListEvents } from '../src/events.js';
import { makeListFeed } from '../src/feed.js';
import type { OutletAccess } from '../src/plans/outlets.js';
import type { PlanStore } from '../src/plans/store.js';
import { createPgSourceStore } from '../src/sources/store.js';
import { as, bearerAuth } from './lists-fixtures.js';
import { NO_AUTH_METHODS, type PlanId } from '@unbiased/shared';

const url = process.env.DATABASE_URL;

describe.skipIf(!url)('outlets by plan on Postgres', () => {
  let sql: Sql;
  const base = `https://outlets-test.example/${process.pid}-${Date.now()}`;
  // In the future, so the events count as recent and no other suite's rows are in the way.
  const day = new Date(Date.UTC(3200, 0, 1) + Math.floor(Math.random() * 35_000) * 86_400_000);
  const at = day.toISOString();
  /** `open` is in the free plan; `never` was never chosen (null) and `closed` was refused. */
  const sources = { open: '', never: '', closed: '' };
  const articles = { open: '', never: '', closed: '' };
  const events = { mixed: '', lockedOnly: '' };
  type Key = keyof typeof sources;

  /** The reader's id is their plan; signed out is Free, as in the real store. */
  const plans = {
    outlets: async (id: PlanId | null): Promise<OutletAccess> => ({
      allCurated: !!id && id !== 'free',
      ownIds: [],
      overLimitIds: [],
    }),
  } as unknown as PlanStore;
  const makeApp = (signInOn = true) =>
    createApp({
      version: 'test',
      checkDb: async () => 'ok',
      auth: { ...bearerAuth(), methods: { ...NO_AUTH_METHODS, emailLink: signInOn } },
      plans,
      listFeed: makeListFeed(sql),
      listEvents: makeListEvents(sql),
      getEvent: makeGetEvent(sql),
      getArticle: makeGetArticle(sql),
      sources: createPgSourceStore(sql),
    });
  const get = async (path: string, reader: PlanId | null, app = makeApp()) => {
    const res = await app.request(path, reader ? { headers: as(reader) } : {});
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, body: (await res.json()) as any };
  };
  const feedOf = async (reader: PlanId | null, app = makeApp()) => {
    const { body } = await get(`/feed?from=${at}&to=${at}`, reader, app);
    return (body.items as { sourceId: string }[]).map((i) => i.sourceId).sort();
  };

  beforeAll(async () => {
    sql = connect(url)!;
    const event = async () => {
      const [row] = await sql<{ id: string }[]>`
        insert into events (title, first_seen_at, last_seen_at)
        values ('Meclis bütçeyi kabul etti', ${at}, ${at}) returning id`;
      return row!.id;
    };
    events.mixed = await event();
    events.lockedOnly = await event();
    for (const [key, free] of [
      ['open', true],
      ['never', null],
      ['closed', false],
    ] as [Key, boolean | null][]) {
      const [source] = await sql<{ id: string }[]>`
        insert into sources (name, url, country, language, is_curated, in_free_plan)
        values (${`Örnek ${key}`}, ${`${base}/${key}`}, 'TR', 'tr', true, ${free}) returning id`;
      const [article] = await sql<{ id: string }[]>`
        insert into articles (source_id, url, title, language, country, published_at)
        values (${source!.id}, ${`${base}/${key}/1`}, ${`Bütçe ${key}`}, 'tr', 'TR', ${at})
        returning id`;
      sources[key] = source!.id;
      articles[key] = article!.id;
      await sql`insert into event_articles (event_id, article_id)
        values (${events.mixed}, ${article!.id})`;
      if (key === 'open') continue;
      await sql`
        with a as (
          insert into articles (source_id, url, title, language, country, published_at)
          values (${source!.id}, ${`${base}/${key}/2`}, 'Deprem', 'tr', 'TR', ${at}::timestamptz -
            interval '1 hour')
          returning id)
        insert into event_articles (event_id, article_id) select ${events.lockedOnly}, id from a`;
    }
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`delete from events where id = any(${Object.values(events)}::uuid[])`;
    await sql`delete from sources where url like ${`${base}/%`}`;
    await sql.end({ timeout: 1 });
  });

  const readers: [string, PlanId | null, boolean][] = [
    ['signed-out', null, false],
    ['Free', 'free', false],
    ['Gold', 'gold', true],
    ['Diamond', 'diamond', true],
  ];

  it.each(readers)('gives %s readers the outlets of their plan', async (_name, reader, all) => {
    expect(await feedOf(reader)).toEqual(all ? Object.values(sources).sort() : [sources.open]);

    const { body: page } = await get('/events?countries=TR&limit=100', reader);
    const listed = (page.items as { id: string; sourceCount: number }[]).filter((e) =>
      Object.values(events).includes(e.id),
    );
    expect(listed.map((e) => e.id).sort()).toEqual(
      all ? Object.values(events).sort() : [events.mixed],
    );
    expect(listed.find((e) => e.id === events.mixed)!.sourceCount).toBe(3);

    const { body: event } = await get(`/events/${events.mixed}`, reader);
    expect(event.articles).toHaveLength(all ? 3 : 1);
    // The counts still cover every outlet.
    expect(event).toMatchObject({ articleCount: 3, lockedArticleCount: all ? 0 : 2 });

    expect((await get(`/articles/${articles.open}`, reader)).status).toBe(200);
    for (const key of ['never', 'closed'] as const) {
      const { status, body } = await get(`/articles/${articles[key]}`, reader);
      expect(status).toBe(all ? 200 : 403);
      if (!all) expect(body.error).toBe('plan_required');
    }

    const { body: list } = await get('/sources?country=TR', reader);
    const locked = (list.sources as { id: string; locked: boolean }[])
      .filter((s) => Object.values(sources).includes(s.id) && s.locked)
      .map((s) => s.id)
      .sort();
    expect(locked).toEqual(all ? [] : [sources.never, sources.closed].sort());
  });

  it('keeps the counts and spread of an event on every page', async () => {
    const { body } = await get(`/events/${events.mixed}?limit=1`, 'free');
    expect(body.nextCursor).toBeNull();
    const { body: gold } = await get(`/events/${events.mixed}?limit=1`, 'gold');
    expect(gold.nextCursor).not.toBeNull();
    expect(body.spread).toEqual(gold.spread);
  });

  it('shows every outlet to everyone while sign-in is off', async () => {
    expect(await feedOf(null, makeApp(false))).toEqual(Object.values(sources).sort());
  });
});
