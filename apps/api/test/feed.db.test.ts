// GET /feed against a real Postgres (CI service, or the compose database), migrated by
// @unbiased/db. Skipped when DATABASE_URL is not set.
//
// The test database is shared with other suites, so every article here is published
// inside a window no other test uses, and every query is limited to that window.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// Load the app first: it extends zod with `.openapi()` before the shared schemas are built.
import { createApp } from '../src/app.js';
import { connect, type Sql } from '../src/db.js';
import { FeedPageSchema, makeListFeed, type FeedPage } from '../src/feed.js';
import { seedAxes } from './seed-axes.js';
import { AXIS_IDS } from '@unbiased/shared';

const url = process.env.DATABASE_URL;

describe.skipIf(!url)('GET /feed on Postgres', () => {
  let sql: Sql;
  let app: ReturnType<typeof createApp>;
  const run = `${process.pid}-${Date.now()}`;

  // A random day between 1901 and 1999.
  const day = new Date(Date.UTC(1901, 0, 1) + Math.floor(Math.random() * 35_000) * 86_400_000);
  const at = (time: string) => `${day.toISOString().slice(0, 10)}T${time}Z`;
  const window = `from=${at('00:00:00')}&to=${at('23:59:59.999999')}`;

  const ids = { us: '', tr: '', de: '' };
  /** Titles, newest first, as the feed must return them. */
  const titles = {
    trLate: 'Merkez Bankası faiz kararını açıkladı',
    usLate: 'Senate passes the budget',
    usTieA: 'Storm hits the coast',
    usTieB: 'Markets close higher',
    trMicro: 'Meclis yeni yasayı kabul etti',
    trMicroEarlier: 'Meclis bütçeyi görüştü',
    deEarly: 'Bundestag beschließt Haushalt',
  };

  const get = async (query: string): Promise<FeedPage> => {
    const res = await app.request(`/feed?${window}&${query}`);
    expect(res.status).toBe(200);
    return FeedPageSchema.parse(await res.json());
  };
  const titlesOf = (page: FeedPage) => page.items.map((a) => a.title);

  beforeAll(async () => {
    sql = connect(url)!;
    app = createApp({ version: 'test', checkDb: async () => 'ok', listFeed: makeListFeed(sql) });

    const source = async (country: string, language: string) => {
      const [row] = await sql<{ id: string }[]>`
        insert into sources (name, url, country, language)
        values (${`Feed test ${country}`}, ${`https://feed-test.example/${run}/${country}`},
          ${country}, ${language})
        returning id`;
      return row!.id;
    };
    ids.us = await source('US', 'en');
    ids.tr = await source('TR', 'tr');
    ids.de = await source('DE', 'de');

    const article = (sourceId: string, title: string, lang: string, country: string, t: string) =>
      sql`
        insert into articles (source_id, url, title, language, country, published_at)
        values (${sourceId}, ${`https://feed-test.example/${run}/${encodeURIComponent(title)}`},
          ${title}, ${lang}, ${country}, ${at(t)}::timestamptz)`;
    await article(ids.tr, titles.trLate, 'tr', 'TR', '18:00:00');
    await article(ids.us, titles.usLate, 'en', 'US', '15:00:00');
    // Same instant: the id breaks the tie, so both must still appear exactly once.
    await article(ids.us, titles.usTieA, 'en', 'US', '12:00:00');
    await article(ids.us, titles.usTieB, 'en', 'US', '12:00:00');
    // Two rows inside the same millisecond: a cursor cut to milliseconds would skip the second.
    await article(ids.tr, titles.trMicro, 'tr', 'TR', '11:59:59.999999');
    await article(ids.tr, titles.trMicroEarlier, 'tr', 'TR', '11:59:59.999500');
    await article(ids.de, titles.deEarly, 'de', 'DE', '06:00:00');
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`delete from sources where url like ${`https://feed-test.example/${run}/%`}`;
    await sql.end({ timeout: 1 });
  });

  /** Expected order, with the two tied rows ordered by id descending. */
  const allNewestFirst = async () => {
    const tie = await sql<{ title: string }[]>`
      select title from articles where source_id = ${ids.us} and title in
        (${titles.usTieA}, ${titles.usTieB}) order by id desc`;
    return [
      titles.trLate,
      titles.usLate,
      ...tie.map((r) => r.title),
      titles.trMicro,
      titles.trMicroEarlier,
      titles.deEarly,
    ];
  };

  it('returns every article in the window, newest first, as Articles', async () => {
    const page = await get('limit=100');
    expect(titlesOf(page)).toEqual(await allNewestFirst());
    expect(page.nextCursor).toBeNull();
    expect(page.items[0]).toMatchObject({
      sourceId: ids.tr,
      language: 'tr',
      country: 'TR',
      summary: null,
      publishedAt: at('18:00:00.000'),
      source: { id: ids.tr, name: 'Feed test TR', url: `https://feed-test.example/${run}/TR` },
    });
  });

  const turkish = () => [titles.trLate, titles.trMicro, titles.trMicroEarlier];

  it('filters by source', async () => {
    expect(titlesOf(await get(`sourceIds=${ids.de}`))).toEqual([titles.deEarly]);
    const two = await get(`sourceIds=${ids.tr},${ids.de}`);
    expect(titlesOf(two)).toEqual([...turkish(), titles.deEarly]);
  });

  it('filters by country', async () => {
    expect(titlesOf(await get('countries=TR'))).toEqual(turkish());
    expect(titlesOf(await get('countries=TR,DE'))).toEqual([...turkish(), titles.deEarly]);
  });

  it('filters by language', async () => {
    expect(titlesOf(await get('languages=de'))).toEqual([titles.deEarly]);
    expect(titlesOf(await get('languages=tr,de'))).toEqual([...turkish(), titles.deEarly]);
  });

  it('filters by date, both ends inclusive', async () => {
    const range = async (from: string, to: string) => {
      const query = new URLSearchParams({ from, to });
      const res = await app.request(`/feed?${query.toString()}`);
      expect(res.status).toBe(200);
      return titlesOf(FeedPageSchema.parse(await res.json()));
    };
    const all = await allNewestFirst();
    expect(await range(at('11:59:59.999999'), at('15:00:00'))).toEqual(all.slice(1, 5));
    // An offset names the same instant: 18:00+03:00 is 15:00Z.
    const plusThree = at('18:00:00').replace('Z', '+03:00');
    expect(await range(at('11:59:59.999999'), plusThree)).toEqual(all.slice(1, 5));
  });

  it('combines filters with AND', async () => {
    expect(titlesOf(await get(`countries=US&sourceIds=${ids.tr}`))).toEqual([]);
    expect(titlesOf(await get(`countries=TR&languages=tr&sourceIds=${ids.tr}`))).toEqual(turkish());
  });

  it('returns an empty page when nothing matches', async () => {
    expect(await get('languages=fr')).toEqual({ items: [], nextCursor: null });
  });

  it('pages through everything without gaps or repeats, ending with a null cursor', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: FeedPage = await get(`limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...titlesOf(page));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(pages).toBe(4);
    expect(seen).toEqual(await allNewestFirst());
  });

  it('has no next page when the last page is exactly full', async () => {
    const first = await get('limit=4');
    expect(first.nextCursor).not.toBeNull();
    const last = await get(`limit=3&cursor=${first.nextCursor}`);
    expect(titlesOf(last)).toEqual([titles.trMicro, titles.trMicroEarlier, titles.deEarly]);
    expect(last.nextCursor).toBeNull();
  });

  it('gives each item its latest blend score per axis, nulls when unscored', async () => {
    await seedAxes(sql);
    const [tr] = await sql<{ id: string }[]>`
      select id from articles where source_id = ${ids.tr} and title = ${titles.trLate}`;
    const score = (axis: string, version: string, value: number, calibrated: boolean, at: string) =>
      sql`insert into article_scores
          (article_id, axis_id, scorer_version, value, confidence, calibrated, created_at)
        values (${tr!.id}, ${axis}, ${version}, ${value}, 0.8, ${calibrated}, ${at}::timestamptz)`;
    await score('government_alignment', 'blend@1.0.0+old', -0.5, true, '2026-01-01T00:00:00Z');
    await score('government_alignment', 'blend@1.0.0+new', 0.6, false, '2026-02-01T00:00:00Z');
    // Not a blend: the feed shows only blended scores.
    await score('economic', 'llm-rubric@1.0.0', 0.9, true, '2026-02-01T00:00:00Z');

    const page = await get('countries=TR,US&limit=2');
    const [turkish, english] = page.items;
    expect(turkish?.title).toBe(titles.trLate);
    expect(turkish?.scores.map((s) => s.axis)).toEqual([...AXIS_IDS]);
    const gov = turkish?.scores.find((s) => s.axis === 'government_alignment');
    expect(gov).toMatchObject({
      score: 0.6,
      confidence: 0.8,
      scorerVersion: 'blend@1.0.0+new',
      calibrated: false,
      basis: null, // a blend written before #694
    });
    expect(gov!.low!).toBeLessThan(0.6);
    expect(gov!.high!).toBeGreaterThan(0.6);
    expect(turkish?.scores.find((s) => s.axis === 'economic')?.score).toBeNull();
    expect(english?.scores.every((s) => s.score === null && s.calibrated === null)).toBe(true);
  });

  it('keeps the filter while paging and does not lose rows inside one millisecond', async () => {
    const first = await get('countries=TR&limit=2');
    expect(titlesOf(first)).toEqual([titles.trLate, titles.trMicro]);
    const last = await get(`countries=TR&limit=2&cursor=${first.nextCursor}`);
    expect(titlesOf(last)).toEqual([titles.trMicroEarlier]);
    expect(last.nextCursor).toBeNull();
  });

  it('marks stories that are kept but never scored, such as sports (#846)', async () => {
    await sql`update articles set unscored_topic = 'sports'
      where source_id = ${ids.tr} and title = ${titles.trMicroEarlier}`;
    const page = await get('countries=TR&limit=3');
    expect(page.items.map((a) => [a.title, a.unscoredTopic])).toEqual([
      [titles.trLate, null],
      [titles.trMicro, null],
      [titles.trMicroEarlier, 'sports'],
    ]);
    expect(page.items[2]!.scores.every((s) => s.score === null)).toBe(true);
  });
});
