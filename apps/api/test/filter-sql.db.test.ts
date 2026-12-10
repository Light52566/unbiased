// Axis-range, event and topic filters against a real Postgres, plus the property that every parsed
// Filter runs as valid SQL. Skipped when DATABASE_URL is not set. Rows live on a random
// day no other suite uses, and every query is limited to that day.
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// Load feed first: it extends zod with `.openapi()` before the shared schemas are built.
import { feedConditions, FeedPageSchema, makeListFeed, type FeedFilter } from '../src/feed.js';
import { createApp } from '../src/app.js';
import { connect, type Sql } from '../src/db.js';
import { cursorArb } from './cursor-arbitrary.js';
import { AXIS_IDS, feedSearchParams } from '@unbiased/shared';
import { filterArb } from '@unbiased/shared/testing';

const url = process.env.DATABASE_URL;

describe.skipIf(!url)('Filter-to-SQL on Postgres', () => {
  let sql: Sql;
  const run = `${process.pid}-${Date.now()}`;
  const day = new Date(Date.UTC(1901, 0, 1) + Math.floor(Math.random() * 35_000) * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const dateRange = { from: `${day}T00:00:00Z`, to: `${day}T23:59:59Z` };
  const ids = { source: '', event: '', low: '', mid: '', high: '' };
  const topic = {
    economy: `economy-${run}`,
    budget: `budget-${run}`,
    migration: `migration-${run}`,
  };

  /** Titles in the window matching `filter`, newest first. */
  const titles = async (filter: Omit<FeedFilter, 'dateRange'>) => {
    const page = await makeListFeed(sql)({ filter: { ...filter, dateRange }, limit: 10 });
    return page.items.map((item) => item.title);
  };

  beforeAll(async () => {
    sql = connect(url)!;
    for (const id of AXIS_IDS) {
      const text = sql.json({ en: id, tr: id });
      await sql`
        insert into bias_axes (id, name, description, negative_pole, positive_pole)
        values (${id}, ${text}, ${text}, ${text}, ${text}) on conflict (id) do nothing`;
    }
    const [source] = await sql<{ id: string }[]>`
      insert into sources (name, url, country, language)
      values ('Filtre testi', ${`https://filter-test.example/${run}`}, 'TR', 'tr') returning id`;
    ids.source = source!.id;
    const article = async (title: string, hour: string) => {
      const [row] = await sql<{ id: string }[]>`
        insert into articles (source_id, url, title, language, country, published_at)
        values (${ids.source}, ${`https://filter-test.example/${run}/${hour}`}, ${title},
          'tr', 'TR', ${`${day}T${hour}:00:00Z`}::timestamptz) returning id`;
      return row!.id;
    };
    ids.low = await article('Muhalefet bütçeyi eleştirdi', '09');
    ids.mid = await article('Merkez Bankası faizi sabit tuttu', '10');
    ids.high = await article('Bakan yeni yatırımları övdü', '11');
    const score = (id: string, version: string, value: number, at: string) =>
      sql`insert into article_scores
          (article_id, axis_id, scorer_version, value, confidence, created_at)
        values (${id}, 'government_alignment', ${version}, ${value}, 0.8, ${at}::timestamptz)`;
    // The latest blend decides; an older blend and a non-blend scorer must be ignored.
    await score(ids.low, 'blend@1.0.0+old', 0.9, '2026-01-01T00:00:00Z');
    await score(ids.low, 'blend@1.0.0+new', -0.7, '2026-02-01T00:00:00Z');
    await score(ids.low, 'llm-rubric@1.0.0', 0.9, '2026-03-01T00:00:00Z');
    await score(ids.mid, 'blend@1.0.0+new', 0.1, '2026-02-01T00:00:00Z');
    await score(ids.high, 'blend@1.0.0+new', 0.8, '2026-02-01T00:00:00Z');
    const [event] = await sql<{ id: string }[]>`
      insert into events (title, first_seen_at, last_seen_at)
      values ('Bütçe görüşmeleri', ${dateRange.from}, ${dateRange.to}) returning id`;
    ids.event = event!.id;
    await sql`insert into event_articles (event_id, article_id)
      values (${ids.event}, ${ids.low}), (${ids.event}, ${ids.high})`;
    // Topic ids are language-neutral; readers see the Turkish label.
    for (const [id, en, tr] of [
      [topic.economy, 'Economy', 'Ekonomi'],
      [topic.budget, 'Budget', 'Bütçe'],
      [topic.migration, 'Migration', 'Göç'],
    ] as const) {
      await sql`insert into topics (id, name) values (${id}, ${sql.json({ en, tr })})`;
    }
    await sql`insert into article_topics (article_id, topic_id, assigned_by) values
      (${ids.low}, ${topic.budget}, 'test@0'),
      (${ids.mid}, ${topic.economy}, 'test@0'),
      (${ids.high}, ${topic.economy}, 'test@0'),
      (${ids.high}, ${topic.budget}, 'test@0')`;
  });

  afterAll(async () => {
    if (!sql) return;
    if (ids.event) await sql`delete from events where id = ${ids.event}`;
    await sql`delete from topics where id = any(${Object.values(topic)}::text[])`;
    await sql`delete from sources where url = ${`https://filter-test.example/${run}`}`;
    await sql.end({ timeout: 1 });
  });

  const gov = (min?: number, max?: number) =>
    titles({
      axisRanges: [
        {
          axis: 'government_alignment',
          ...(min !== undefined && { min }),
          ...(max !== undefined && { max }),
        },
      ],
    });

  it('filters on the latest blend per axis, bounds inclusive', async () => {
    expect(await gov(-1, 0)).toEqual(['Muhalefet bütçeyi eleştirdi']);
    // 0.1 is stored as real; the bound must still include it.
    expect(await gov(0.1, 0.1)).toEqual(['Merkez Bankası faizi sabit tuttu']);
    expect(await gov(0.5)).toEqual(['Bakan yeni yatırımları övdü']);
    expect(await gov()).toHaveLength(3);
  });

  it('treats bounds too small for real as 0 instead of failing', async () => {
    // fast-check found `max: -5e-324`, which Postgres rejects as out of range for real.
    expect(await gov(undefined, -5e-324)).toEqual(['Muhalefet bütçeyi eleştirdi']);
    expect(await gov(1e-40)).toEqual([
      'Bakan yeni yatırımları övdü',
      'Merkez Bankası faizi sabit tuttu',
    ]);
  });

  it('drops articles with no blend on a ranged axis', async () => {
    expect(await titles({ axisRanges: [{ axis: 'economic' }] })).toEqual([]);
  });

  it('keeps articles in any listed event, combined with other fields by AND', async () => {
    expect(await titles({ eventIds: [ids.event] })).toEqual([
      'Bakan yeni yatırımları övdü',
      'Muhalefet bütçeyi eleştirdi',
    ]);
    expect(
      await titles({
        eventIds: [ids.event],
        axisRanges: [{ axis: 'government_alignment', max: 0 }],
      }),
    ).toEqual(['Muhalefet bütçeyi eleştirdi']);
  });

  it('keeps articles with any listed topic, combined with other fields by AND', async () => {
    expect(await titles({ topics: [topic.economy] })).toEqual([
      'Bakan yeni yatırımları övdü',
      'Merkez Bankası faizi sabit tuttu',
    ]);
    // OR across topics; an article with both topics appears once.
    expect(await titles({ topics: [topic.economy, topic.budget] })).toHaveLength(3);
    expect(await titles({ topics: [topic.migration] })).toEqual([]);
    expect(
      await titles({ topics: [topic.economy], eventIds: [ids.event], languages: ['tr'] }),
    ).toEqual(['Bakan yeni yatırımları övdü']);
    expect(
      await titles({
        topics: [topic.budget],
        axisRanges: [{ axis: 'government_alignment', max: 0 }],
      }),
    ).toEqual(['Muhalefet bütçeyi eleştirdi']);
    expect(await titles({ topics: [topic.economy], languages: ['en'] })).toEqual([]);
  });

  it('applies axis.<id> and eventIds query params on GET /feed', async () => {
    const app = createApp({
      version: 'test',
      checkDb: async () => 'ok',
      listFeed: makeListFeed(sql),
    });
    const feed = async (query: string) => {
      const window = feedSearchParams({ filter: { dateRange } }).toString();
      const res = await app.request(`/feed?${window}&${query}`);
      expect(res.status).toBe(200);
      return FeedPageSchema.parse(await res.json()).items.map((item) => item.title);
    };
    expect(await feed('axis.government_alignment=0.1,')).toEqual([
      'Bakan yeni yatırımları övdü',
      'Merkez Bankası faizi sabit tuttu',
    ]);
    expect(await feed(`eventIds=${ids.event}&axis.government_alignment=,0`)).toEqual([
      'Muhalefet bütçeyi eleştirdi',
    ]);
    expect(await feed('axis.economic=,')).toEqual([]);
    expect(await feed(`topics=${topic.migration},${topic.budget}`)).toEqual([
      'Bakan yeni yatırımları övdü',
      'Muhalefet bütçeyi eleştirdi',
    ]);
  });

  it('runs every parsed filter (with or without a cursor) as valid SQL', async () => {
    await fc.assert(
      fc.asyncProperty(
        filterArb,
        fc.option(cursorArb, { nil: undefined }),
        async (filter, cursor) => {
          const where = sql` and `.join([sql`true`, ...feedConditions(sql, filter, cursor)]);
          await sql`select a.id from articles a where ${where} limit 1`;
        },
      ),
      { numRuns: 200 },
    );
  });
});
