// GET /articles/{id} against a real Postgres (CI service, or the compose database),
// migrated by @unbiased/db. Skipped when DATABASE_URL is not set.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// Load the app first: it extends zod with `.openapi()` before the shared schemas are built.
import { createApp } from '../src/app.js';
import { ArticleDetailSchema, makeGetArticle } from '../src/articles.js';
import { connect, type Sql } from '../src/db.js';
import { seedAxes } from './seed-axes.js';
import { AXIS_IDS, type ArticleAxisScore } from '@unbiased/shared';

const url = process.env.DATABASE_URL;

// The newer blend sorts *before* the older one as a string, so only created_at picks it.
const NEW = 'blend@1.0.0+000000000000';
const OLD = 'blend@1.0.0+ffffffffffff';

const noScore = (axis: ArticleAxisScore['axis']): ArticleAxisScore => ({
  axis,
  score: null,
  confidence: null,
  low: null,
  high: null,
  scorerVersion: null,
  calibrated: null,
  basis: null,
  disagreement: null,
  evidence: [],
  models: [],
  relative: { event: null, feed: null, outlet: null },
});

describe.skipIf(!url)('GET /articles/{id} on Postgres', () => {
  let sql: Sql;
  let app: ReturnType<typeof createApp>;
  const run = `${process.pid}-${Date.now()}`;
  const base = `https://article-test.example/${run}`;
  const ids: Record<string, string> = {};
  let eventId = '';

  async function source(key: string, name: string, country: string, language: string) {
    const [row] = await sql<{ id: string }[]>`
      insert into sources (name, url, country, language)
      values (${name}, ${`${base}/${key}/`}, ${country}, ${language})
      returning id`;
    ids[key] = row!.id;
  }

  async function article(key: string, src: string, title: string, publishedAt: string) {
    const [s] = await sql<{ country: string; language: string }[]>`
      select country, language from sources where id = ${ids[src]!}::uuid`;
    const [row] = await sql<{ id: string }[]>`
      insert into articles (source_id, url, title, summary, language, country, published_at)
      values (${ids[src]!}, ${`${base}/${src}/${key}`}, ${title}, null, ${s!.language},
        ${s!.country}, ${publishedAt})
      returning id`;
    ids[key] = row!.id;
  }

  async function score(
    key: string,
    axis: string,
    version: string,
    value: number,
    at: string,
    evidence: { start: number; end: number; quote: string }[] = [],
    disagreement: number | null = null,
  ) {
    await sql`
      insert into article_scores
        (article_id, axis_id, scorer_version, value, confidence, evidence, disagreement, created_at)
      values (${ids[key]!}, ${axis}, ${version}, ${value}, 0.8, ${sql.json(evidence)},
        ${disagreement}, ${at})`;
  }

  const ZAM = { start: 0, end: 25, quote: 'Asgari ücrete ara zam yok' };

  beforeAll(async () => {
    sql = connect(url)!;
    app = createApp({
      version: 'test',
      checkDb: async () => 'ok',
      getArticle: makeGetArticle(sql),
    });
    await seedAxes(sql);
    await source('tr', 'Örnek Haber', 'TR', 'tr');
    await source('us', 'Example Times', 'US', 'en');
    await article(
      'plain',
      'tr',
      'Merkez Bankası faiz kararını açıkladı',
      '2026-12-01T09:00:00+03:00',
    );
    await article('a', 'tr', 'Asgari ücrete ara zam yok', '2026-12-01T10:00:00+03:00');
    await article('b', 'us', 'No mid-year minimum wage rise in Türkiye', '2026-12-01T12:00:00Z');
    await article('c', 'tr', 'Sendikalar zam talebini yineledi', '2026-11-20T10:00:00+03:00');
    await article('d', 'us', 'Turkish wages stay frozen', '2026-12-02T12:00:00Z');
    await article('h', 'us', 'Lira slips after rate decision', '2026-11-25T12:00:00Z');
    await article('i', 'tr', 'Enflasyon beklentileri yükseldi', '2026-10-15T10:00:00+03:00');
    await article('f', 'tr', 'Yaz dönemi ekonomi özeti', '2026-08-01T10:00:00+03:00');
    await article('g', 'tr', 'Yeni yıl bütçesi açıklandı', '2026-12-05T10:00:00+03:00');

    const [event] = await sql<{ id: string }[]>`
      insert into events (title, first_seen_at, last_seen_at)
      values (${`wage ${run}`}, '2026-11-20T00:00:00Z', '2026-12-02T12:00:00Z') returning id`;
    eventId = event!.id;
    for (const key of ['a', 'b', 'c', 'd']) {
      await sql`insert into event_articles (event_id, article_id) values (${eventId}, ${ids[key]!})`;
    }

    // a: latest economic blend is NEW at 0.25; an older blend and a newer non-blend row are ignored.
    // Evidence comes from the latest blend row only, not older blends or per-scorer rows.
    const stale = [{ start: 0, end: 6, quote: 'Asgari' }];
    // Disagreement likewise: two judges 0.5 apart on the latest blend, not the older 1.5.
    await score('a', 'economic', OLD, 0.9, '2026-12-01T11:00:00Z', stale, 1.5);
    await score('a', 'economic', NEW, 0.25, '2026-12-02T11:00:00Z', [ZAM], 0.5);
    await score('a', 'economic', 'llm-rubric@1.0.0', -0.9, '2026-12-03T11:00:00Z', stale);
    await score('a', 'government_alignment', NEW, 0.5, '2026-12-02T11:00:00Z');
    await score('b', 'economic', NEW, 0.75, '2026-12-02T11:00:00Z'); // event, feed
    await score('c', 'economic', NEW, -0.25, '2026-12-02T11:00:00Z'); // event, outlet
    await score('d', 'economic', OLD, -1, '2026-12-02T11:00:00Z'); // event, other version
    await score('h', 'economic', NEW, 0.5, '2026-12-02T11:00:00Z'); // feed
    await score('i', 'economic', NEW, -0.5, '2026-12-02T11:00:00Z'); // outlet
    await score('f', 'economic', NEW, 1, '2026-12-02T11:00:00Z'); // same source, > 90 days before
    await score('g', 'economic', NEW, 1, '2026-12-06T11:00:00Z'); // same source, after a
  });

  afterAll(async () => {
    if (!sql) return;
    if (eventId) await sql`delete from events where id = ${eventId}::uuid`;
    await sql`delete from sources where url like ${`${base}/%`}`;
    await sql.end({ timeout: 1 });
  });

  it('returns the article and its source, with null scores when there are no blend rows', async () => {
    const res = await app.request(`/articles/${ids.plain}?sourceIds=${ids.us}`);
    expect(res.status).toBe(200);
    expect(ArticleDetailSchema.parse(await res.json())).toEqual({
      id: ids.plain,
      sourceId: ids.tr,
      url: `${base}/tr/plain`,
      title: 'Merkez Bankası faiz kararını açıkladı',
      summary: null,
      language: 'tr',
      country: 'TR',
      publishedAt: '2026-12-01T06:00:00.000Z',
      unscoredTopic: null,
      source: { id: ids.tr, name: 'Örnek Haber', url: `${base}/tr/` },
      scores: AXIS_IDS.map(noScore),
    });
  });

  it('returns the topic of a story that is kept but never scored (#846)', async () => {
    await sql`update articles set unscored_topic = 'sports' where id = ${ids.plain!}`;
    try {
      const res = await app.request(`/articles/${ids.plain}`);
      expect(res.status).toBe(200);
      const story = ArticleDetailSchema.parse(await res.json());
      expect(story.unscoredTopic).toBe('sports');
      expect(story.scores).toEqual(AXIS_IDS.map(noScore));
    } finally {
      await sql`update articles set unscored_topic = null where id = ${ids.plain!}`;
    }
  });

  it('returns the latest blend, its band and the score relative to each peer set', async () => {
    const res = await app.request(`/articles/${ids.a}?sourceIds=${ids.us}`);
    expect(res.status).toBe(200);
    const { scores } = ArticleDetailSchema.parse(await res.json());
    expect(scores.map((s) => s.axis)).toEqual([...AXIS_IDS]);
    const [economic, social, government] = scores;

    expect(economic).toMatchObject({
      score: 0.25,
      scorerVersion: NEW,
      calibrated: false,
      basis: null, // written before #694
      disagreement: 0.5,
      evidence: [ZAM],
      models: [{ kind: 'llm', scorerVersion: 'llm-rubric@1.0.0', score: -0.9, confidence: 0.8 }],
    });
    expect(economic!.low).toBeCloseTo(-0.25, 6);
    expect(economic!.high).toBeCloseTo(0.75, 6);
    // Event: b 0.75 and c -0.25 (d is on another blend version).
    expect(economic!.relative.event).toEqual({
      relative: 0,
      median: 0.25,
      percentile: 50,
      label: 'similar',
      peerCount: 2,
    });
    // Feed (the US source): b 0.75 and h 0.5.
    expect(economic!.relative.feed).toEqual({
      relative: -0.375,
      median: 0.625,
      percentile: 0,
      label: 'much_lower',
      peerCount: 2,
    });
    // Outlet: c -0.25 and i -0.5 (f is more than 90 days earlier, g is later).
    expect(economic!.relative.outlet).toEqual({
      relative: 0.625,
      median: -0.375,
      percentile: 100,
      label: 'much_higher',
      peerCount: 2,
    });

    expect(social).toEqual(noScore('social'));
    // A score with no peers on its axis: values, but null relative scores. One judge: no
    // disagreement.
    expect(government).toMatchObject({
      score: 0.5,
      disagreement: null,
      evidence: [],
      relative: { event: null, feed: null, outlet: null },
    });
  });

  it('says what the blend rests on and lists the latest score of each model, LLMs first', async () => {
    await article('k', 'tr', 'Bütçe görüşmeleri sürüyor', '2026-12-03T10:00:00+03:00');
    const rows = [
      ['clf-berturk@1.0.0+aaaaaaaaaaaa', 0.4, '2026-12-03T08:00:00Z', null],
      ['clf-berturk@1.0.0+bbbbbbbbbbbb', 0.3, '2026-12-03T09:00:00Z', null], // retrained: newer
      ['source-prior@1.0.0', -0.1, '2026-12-03T09:00:00Z', null],
      ['gemini-rubric@1.0.0+cccccccccccc', -0.2, '2026-12-03T07:00:00Z', null],
      [NEW, 0.2, '2026-12-03T09:00:00Z', 'classifier'],
    ] as const;
    for (const [version, value, at, basis] of rows) {
      await sql`
        insert into article_scores
          (article_id, axis_id, scorer_version, value, confidence, basis, created_at)
        values (${ids.k!}, 'government_alignment', ${version}, ${value}, 0.6, ${basis}, ${at})`;
    }
    const res = await app.request(`/articles/${ids.k}`);
    const government = ArticleDetailSchema.parse(await res.json()).scores[2]!;
    expect(government.basis).toBe('classifier');
    expect(government.models).toEqual([
      { kind: 'llm', scorerVersion: rows[3][0], score: -0.2, confidence: 0.6 },
      { kind: 'classifier', scorerVersion: rows[1][0], score: 0.3, confidence: 0.6 },
    ]);
  });

  it('compares with only the newest feedPeerLimit articles matching the filter', async () => {
    // US articles up to 1 December: b (1 Dec, 0.75) and h (25 Nov, 0.5). A cap of 1 keeps b.
    const capped = createApp({
      version: 'test',
      checkDb: async () => 'ok',
      getArticle: makeGetArticle(sql, { feedPeerLimit: 1 }),
    });
    const query = `sourceIds=${ids.us}&to=2026-12-01T23:59:59Z`;

    const all = ArticleDetailSchema.parse(
      await (await app.request(`/articles/${ids.a}?${query}`)).json(),
    );
    expect(all.scores[0]!.relative.feed).toMatchObject({ median: 0.625, peerCount: 2 });

    const res = await capped.request(`/articles/${ids.a}?${query}`);
    expect(res.status).toBe(200);
    const { scores } = ArticleDetailSchema.parse(await res.json());
    expect(scores[0]!.relative.feed).toEqual({
      relative: -0.5,
      median: 0.75,
      percentile: 0,
      label: 'much_lower',
      peerCount: 1,
    });
    // The cap applies to the feed only: event and outlet peers are unchanged.
    expect(scores[0]!.relative.event).toMatchObject({ peerCount: 2 });
    expect(scores[0]!.relative.outlet).toMatchObject({ peerCount: 2 });
  });

  it('does not count the article itself towards the feed cap', async () => {
    // Turkish articles from November up to a (1 Dec 10:00 +03), newest first: a itself,
    // plain (unscored), c (-0.25). A cap of 2 peers is plain and c, not a and plain.
    const capped = createApp({
      version: 'test',
      checkDb: async () => 'ok',
      getArticle: makeGetArticle(sql, { feedPeerLimit: 2 }),
    });
    const res = await capped.request(
      `/articles/${ids.a}?sourceIds=${ids.tr}&from=2026-11-01T00:00:00Z&to=2026-12-01T07:00:00Z`,
    );
    const { scores } = ArticleDetailSchema.parse(await res.json());
    expect(scores[0]!.relative.feed).toMatchObject({ median: -0.25, peerCount: 1 });
  });

  it('returns a null feed comparison when no feed filter is given', async () => {
    const res = await app.request(`/articles/${ids.a}`);
    const { scores } = ArticleDetailSchema.parse(await res.json());
    expect(scores[0]!.relative.feed).toBeNull();
    expect(scores[0]!.relative.event).not.toBeNull();
  });

  it('answers 404 for an id with no article', async () => {
    const res = await app.request('/articles/00000000-0000-4000-8000-000000000000');
    expect(res.status).toBe(404);
  });
});
