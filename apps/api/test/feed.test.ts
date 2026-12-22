// /feed request handling without a database: params to Filter, validation, cursors.
// The SQL itself is covered against Postgres in feed.db.test.ts.
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { connect } from '../src/db.js';
import {
  decodeCursor,
  encodeCursor,
  FEED_DEFAULT_LIMIT,
  feedConditions,
  FeedPageSchema,
  type FeedCursor,
  type FeedFilter,
  type FeedPage,
  type FeedQuery,
} from '../src/feed.js';
import { AXIS_IDS, feedSearchParams } from '@unbiased/shared';
import { filterArb } from '@unbiased/shared/testing';

const SOURCE_A = '0b6f0d6e-1c1a-4a57-9a4e-6f4f0f0d2a10';
const SOURCE_B = '5d3c1f6a-8e2b-4c7d-9f10-2a3b4c5d6e7f';

const article = {
  id: '7f8e9d0c-1b2a-4c3d-8e4f-5a6b7c8d9e0f',
  sourceId: SOURCE_A,
  url: 'https://ornek.example/haber',
  title: 'Merkez Bankası faiz kararını açıkladı',
  summary: null,
  language: 'tr',
  country: 'TR',
  publishedAt: '2026-12-01T06:00:00.000Z',
  source: { id: SOURCE_A, name: 'Örnek Haber', url: 'https://ornek.example' },
  scores: [
    {
      axis: 'government_alignment' as const,
      score: 0.6,
      confidence: 0.8,
      low: 0.1,
      high: 1,
      scorerVersion: 'blend@1.0.0+abc',
      calibrated: false,
    },
  ],
};

/** An app whose feed records every query it receives and answers with `page`. */
function recordingApp(page: FeedPage = { items: [article], nextCursor: null }) {
  const calls: FeedQuery[] = [];
  const app = createApp({
    version: 'test',
    checkDb: async () => 'ok',
    listFeed: async (query) => {
      calls.push(query);
      return page;
    },
  });
  return { app, calls };
}

describe('GET /feed', () => {
  it('returns a page and applies no filter by default', async () => {
    const { app, calls } = recordingApp();
    const res = await app.request('/feed');
    expect(res.status).toBe(200);
    expect(FeedPageSchema.parse(await res.json())).toEqual({ items: [article], nextCursor: null });
    expect(calls).toEqual([
      { filter: {}, limit: FEED_DEFAULT_LIMIT, cursor: undefined, outlets: undefined },
    ]);
  });

  it('turns the source filter into sourceIds', async () => {
    const { app, calls } = recordingApp();
    await app.request(`/feed?sourceIds=${SOURCE_A},${SOURCE_B}`);
    expect(calls[0]?.filter).toEqual({ sourceIds: [SOURCE_A, SOURCE_B] });
  });

  it('turns the country filter into countries', async () => {
    const { app, calls } = recordingApp();
    await app.request('/feed?countries=US,TR');
    expect(calls[0]?.filter).toEqual({ countries: ['US', 'TR'] });
  });

  it('turns the language filter into languages', async () => {
    const { app, calls } = recordingApp();
    await app.request('/feed?languages=tr,pt-BR');
    expect(calls[0]?.filter).toEqual({ languages: ['tr', 'pt-BR'] });
  });

  it('turns from and to into a date range, either end open', async () => {
    const { app, calls } = recordingApp();
    await app.request('/feed?from=2026-12-01T00:00:00Z&to=2026-12-08T00:00:00%2B03:00');
    await app.request('/feed?from=2026-12-01T00:00:00Z');
    await app.request('/feed?to=2026-12-08T00:00:00Z');
    expect(calls.map((c) => c.filter)).toEqual([
      { dateRange: { from: '2026-12-01T00:00:00Z', to: '2026-12-08T00:00:00+03:00' } },
      { dateRange: { from: '2026-12-01T00:00:00Z' } },
      { dateRange: { to: '2026-12-08T00:00:00Z' } },
    ]);
  });

  it('turns eventIds and axis.<id>=min,max into eventIds and axisRanges', async () => {
    const { app, calls } = recordingApp();
    const event = '3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c';
    await app.request(
      `/feed?eventIds=${event}&axis.government_alignment=0.1,&axis.economic=-0.5,0.25&axis.social=,`,
    );
    await app.request('/feed?axis.social=,-1e-7');
    expect(calls.map((c) => c.filter)).toEqual([
      {
        eventIds: [event],
        // AXIS_IDS order; an empty bound is open.
        axisRanges: [
          { axis: 'economic', min: -0.5, max: 0.25 },
          { axis: 'social' },
          { axis: 'government_alignment', min: 0.1 },
        ],
      },
      { axisRanges: [{ axis: 'social', max: -1e-7 }] },
    ]);
  });

  it('combines filters and passes limit and cursor through', async () => {
    const { app, calls } = recordingApp();
    const cursor = encodeCursor({ publishedAt: '2026-12-01T06:00:00.123456Z', id: article.id });
    await app.request(`/feed?countries=TR&languages=tr&limit=5&cursor=${cursor}`);
    expect(calls[0]).toEqual({
      filter: { countries: ['TR'], languages: ['tr'] },
      limit: 5,
      cursor: { publishedAt: '2026-12-01T06:00:00.123456Z', id: article.id },
      outlets: undefined,
    });
  });

  it('passes an empty page through', async () => {
    const { app } = recordingApp({ items: [], nextCursor: null });
    const res = await app.request('/feed?countries=DE');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [], nextCursor: null });
  });

  it.each([
    ['a lower-case country', 'countries=us'],
    ['an empty list', 'countries='],
    ['a blank list item', 'languages=en,'],
    ['a non-canonical language', 'languages=EN'],
    ['a source id that is not a uuid', 'sourceIds=bbc'],
    ['a date without an offset', 'from=2026-12-01T00:00:00'],
    ['from after to', 'from=2026-12-08T00:00:00Z&to=2026-12-01T00:00:00Z'],
    ['limit 0', 'limit=0'],
    ['limit above the maximum', 'limit=101'],
    ['a non-numeric limit', 'limit=ten'],
    ['a cursor this API did not issue', 'cursor=not-a-cursor'],
    ['an event id that is not a uuid', 'eventIds=budget'],
    ['a topic given as a localized label', `topics=${encodeURIComponent('Göç')}`],
    ['an empty topic list', 'topics='],
    ['an axis range with min above max', 'axis.economic=0.5,-0.5'],
    ['an axis bound above 1', 'axis.economic=,1.5'],
    ['an axis bound below -1', 'axis.social=-2,'],
    ['an unknown axis', 'axis.religion=-1,1'],
    ['an axis range without a comma', 'axis.economic=0.5'],
    ['an axis range with three bounds', 'axis.economic=0,0.1,0.2'],
    ['an axis bound that is not a number', 'axis.economic=left,'],
    ['a hex axis bound', 'axis.economic=0x1,'],
    ['an axis given twice', 'axis.economic=0,1&axis.economic=-1,0'],
  ])('answers 400 for %s', async (_, query) => {
    const { app, calls } = recordingApp();
    const res = await app.request(`/feed?${query}`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; issues: unknown[] };
    expect(body.error).toBe('invalid_request');
    expect(body.issues.length).toBeGreaterThan(0);
    expect(calls).toEqual([]);
  });

  it('answers 503 when no database is configured', async () => {
    const app = createApp({ version: 'test', checkDb: async () => 'unconfigured' });
    const res = await app.request('/feed');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'unavailable' });
  });

  it('is described in the OpenAPI document', async () => {
    const { app } = recordingApp();
    const doc = (await (await app.request('/openapi.json')).json()) as {
      paths: Record<string, { get?: { parameters?: { name: string }[] } }>;
      components: { schemas: Record<string, unknown> };
    };
    const names = doc.paths['/feed']?.get?.parameters?.map((p) => p.name);
    expect(names).toEqual([
      'sourceIds',
      'countries',
      'languages',
      'from',
      'to',
      'eventIds',
      'topics',
      ...AXIS_IDS.map((axis) => `axis.${axis}`),
      'sort',
      'balance',
      ...AXIS_IDS.map((axis) => `balance.${axis}`),
      'limit',
      'cursor',
    ]);
    expect(doc.components.schemas.FeedPage).toBeDefined();
    const item = doc.components.schemas.FeedItem as { required?: string[] } | undefined;
    expect(item?.required).toContain('scores');
  });
});

describe('feedSearchParams then GET /feed', () => {
  it('gives back the same Filter', async () => {
    const { app, calls } = recordingApp();
    await fc.assert(
      fc.asyncProperty(filterArb, async (filter) => {
        calls.length = 0;
        const res = await app.request(`/feed?${feedSearchParams({ filter }).toString()}`);
        expect(res.status).toBe(200);
        // `dateRange: {}` constrains nothing, exactly like no dateRange; a query string has
        // only one way to say it.
        const { dateRange, ...rest } = filter;
        const expected = dateRange?.from || dateRange?.to ? filter : rest;
        expect(calls[0]?.filter).toEqual(expected);
      }),
    );
  });
});

describe('feedConditions', () => {
  // Builds SQL text only; this pool never connects.
  const sql = connect('postgres://nobody@127.0.0.1:1/none')!;
  afterAll(async () => {
    await sql.end({ timeout: 0 });
  });
  const render = (filter: FeedFilter, cursor?: FeedCursor) => {
    const query = sql`select 1 where ${sql` and `.join([sql`true`, ...feedConditions(sql, filter, cursor)])}`;
    return { text: query.text, parameters: query.parameters };
  };

  it('adds no condition for an empty filter', () => {
    expect(render({})).toEqual({ text: 'select 1 where true', parameters: [] });
  });

  it('turns every filter and the cursor into bound parameters', () => {
    const cursor = { publishedAt: '2026-12-01T06:00:00.123456Z', id: article.id };
    const { text, parameters } = render(
      {
        sourceIds: [SOURCE_A],
        countries: ['TR', 'DE'],
        languages: ['tr'],
        dateRange: { from: '2026-12-01T00:00:00Z', to: '2026-12-08T00:00:00+03:00' },
      },
      cursor,
    );
    expect(text).toBe(
      'select 1 where true and a.source_id = any($1::uuid[]) and a.country = any($2::text[])' +
        ' and a.language = any($3::text[]) and a.published_at >= $4::timestamptz' +
        ' and a.published_at <= $5::timestamptz' +
        ' and (a.published_at, a.id) < ($6::timestamptz, $7::uuid)',
    );
    expect(parameters).toEqual([
      [SOURCE_A],
      ['TR', 'DE'],
      ['tr'],
      '2026-12-01T00:00:00Z',
      '2026-12-08T00:00:00+03:00',
      cursor.publishedAt,
      cursor.id,
    ]);
  });
});

describe('feed sort and balance', () => {
  // A seeded page, newest first: right-leaning stories crowd the top, centre ones come later.
  const leanings = [0.8, 0.7, 0.9, -0.8, 0.6, 0.8, 0, 0.1, -0.7, -0.1, 0.05, 0.75];
  const seeded: FeedPage = {
    items: leanings.map((score, i) => ({
      ...article,
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
      language: i % 2 === 0 ? 'tr' : 'en',
      scores: [{ ...article.scores[0]!, axis: 'economic' as const, score }],
    })),
    nextCursor: 'next-page',
  };
  const read = async (query: string) => {
    const { app } = recordingApp(seeded);
    const res = await app.request(`/feed${query}`);
    expect(res.status).toBe(200);
    return FeedPageSchema.parse(await res.json());
  };
  const ids = (page: FeedPage) => page.items.map((item) => item.id);
  /** Centre articles (score in the middle third) among the first `n`. */
  const centreInTop = (page: FeedPage, n: number) =>
    page.items.slice(0, n).filter((item) => Math.abs(item.scores[0]!.score!) < 1 / 3).length;

  it('keeps newest first by default and with sort=newest', async () => {
    expect(ids(await read(''))).toEqual(ids(seeded));
    expect(ids(await read('?sort=newest'))).toEqual(ids(seeded));
  });

  it('re-ranks the page with sort=balanced, keeping its articles and cursor', async () => {
    const page = await read('?sort=balanced');
    expect(ids(page)).not.toEqual(ids(seeded));
    expect([...ids(page)].sort()).toEqual([...ids(seeded)].sort());
    expect(page.nextCursor).toBe('next-page');
    expect(centreInTop(page, 6)).toBeGreaterThan(centreInTop(seeded, 6));
  });

  it('gives a different mix for a different balance target', async () => {
    const centre = await read('?sort=balanced&balance=1,4,1');
    const edges = await read('?sort=balanced&balance=4,1,4');
    expect(centreInTop(centre, 6)).toBeGreaterThan(centreInTop(edges, 6));
  });

  it('ranks each axis toward its own balance.<axis> target', async () => {
    // Each article is scored on economic and social; social leans the other way.
    const twoAxes: FeedPage = {
      ...seeded,
      items: seeded.items.map((item, i) => ({
        ...item,
        scores: [
          item.scores[0]!,
          { ...item.scores[0]!, axis: 'social' as const, score: i % 3 === 0 ? 0 : -0.8 },
        ],
      })),
    };
    const readTwo = async (query: string) => {
      const { app } = recordingApp(twoAxes);
      const res = await app.request(`/feed${query}`);
      expect(res.status).toBe(200);
      return FeedPageSchema.parse(await res.json());
    };
    const economicCentre = await readTwo(
      '?sort=balanced&balance.economic=1,8,1&balance.social=8,1,8',
    );
    const socialCentre = await readTwo(
      '?sort=balanced&balance.economic=8,1,8&balance.social=1,8,1',
    );
    expect(ids(economicCentre)).not.toEqual(ids(socialCentre));
    expect(centreInTop(economicCentre, 6)).toBeGreaterThan(centreInTop(socialCentre, 6));
  });

  it('uses balance on axes without their own balance.<axis>', async () => {
    const overridden = await read('?sort=balanced&balance=4,1,4&balance.economic=1,4,1');
    expect(ids(overridden)).toEqual(ids(await read('?sort=balanced&balance=1,4,1')));
    expect(ids(overridden)).not.toEqual(ids(await read('?sort=balanced&balance=4,1,4')));
    const otherAxis = await read('?sort=balanced&balance=1,4,1&balance.social=4,1,4');
    expect(ids(otherAxis)).toEqual(ids(await read('?sort=balanced&balance=1,4,1')));
  });

  it.each([
    'sort=oldest',
    'balance=1,1,1',
    'sort=balanced&balance=0,0,0',
    'sort=balanced&balance=x',
    'balance.economic=1,1,1',
    'sort=balanced&balance.economic=1',
    'sort=balanced&balance.economic=1,1,1,1,1,1',
    'sort=balanced&balance.social=0,0',
    'sort=balanced&balance.social=1,,1',
    'sort=balanced&balance.social=-1,1',
    'sort=balanced&balance.ekonomik=1,1,1',
  ])('rejects %s', async (query) => {
    const { app, calls } = recordingApp(seeded);
    const res = await app.request(`/feed?${query}`);
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});

describe('feed cursor', () => {
  it('round-trips and keeps microseconds', () => {
    const cursor = { publishedAt: '2026-12-01T06:00:00.123456Z', id: article.id };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  it('rejects anything else', () => {
    expect(decodeCursor('')).toBeUndefined();
    expect(decodeCursor('%%%')).toBeUndefined();
    expect(decodeCursor(Buffer.from('{"a":1}').toString('base64url'))).toBeUndefined();
    expect(decodeCursor(Buffer.from('["yesterday","x"]').toString('base64url'))).toBeUndefined();
  });
});
