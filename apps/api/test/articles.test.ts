// GET /articles/{id} request handling without a database. The SQL is covered against
// Postgres in articles.db.test.ts.
import type { ArticleDetail } from '@unbiased/shared';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { ArticleDetailSchema, evidenceSpans } from '../src/articles.js';

const ID = '7f8e9d0c-1b2a-4c3d-8e4f-5a6b7c8d9e0f';
const SOURCE = '0b6f0d6e-1c1a-4a57-9a4e-6f4f0f0d2a10';

const article: ArticleDetail = {
  id: ID,
  sourceId: SOURCE,
  url: 'https://ornek.example/haber',
  title: 'Merkez Bankası faiz kararını açıkladı',
  summary: 'Kurul politika faizini sabit tuttu.',
  language: 'tr',
  country: 'TR',
  publishedAt: '2026-12-01T06:00:00.000Z',
  source: { id: SOURCE, name: 'Örnek Haber', url: 'https://ornek.example/' },
  scores: [],
};

function recordingApp() {
  const calls: string[] = [];
  const feeds: unknown[] = [];
  const app = createApp({
    version: 'test',
    checkDb: async () => 'ok',
    getArticle: async (id, feed) => {
      calls.push(id);
      feeds.push(feed);
      return id === ID ? article : undefined;
    },
  });
  return { app, calls, feeds };
}

describe('GET /articles/{id}', () => {
  it('returns the article with its source name', async () => {
    const { app, calls } = recordingApp();
    const res = await app.request(`/articles/${ID}`);
    expect(res.status).toBe(200);
    expect(ArticleDetailSchema.parse(await res.json())).toEqual(article);
    expect(calls).toEqual([ID]);
  });

  it('answers 404 for an unknown id', async () => {
    const { app } = recordingApp();
    const res = await app.request('/articles/00000000-0000-4000-8000-000000000000');
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: 'not_found' });
  });

  it('answers 400 for an id that is not a uuid, without reading', async () => {
    const { app, calls } = recordingApp();
    const res = await app.request('/articles/not-a-uuid');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_request' });
    expect(calls).toEqual([]);
  });

  it('passes the feed filter params on as the feed peer set', async () => {
    const { app, feeds } = recordingApp();
    const res = await app.request(`/articles/${ID}?sourceIds=${SOURCE}&countries=TR`);
    expect(res.status).toBe(200);
    expect(feeds).toEqual([{ sourceIds: [SOURCE], countries: ['TR'] }]);
  });

  it('passes event and axis-range params on as the feed peer set', async () => {
    const { app, feeds } = recordingApp();
    const res = await app.request(`/articles/${ID}?eventIds=${SOURCE}&axis.social=-0.5,`);
    expect(res.status).toBe(200);
    expect(feeds).toEqual([{ eventIds: [SOURCE], axisRanges: [{ axis: 'social', min: -0.5 }] }]);
  });

  it.each(['axis.social=0.5,-0.5', 'axis.religion=,'])(
    'answers 400 for an invalid axis range (%s), without reading',
    async (query) => {
      const { app, calls } = recordingApp();
      const res = await app.request(`/articles/${ID}?${query}`);
      expect(res.status).toBe(400);
      expect(calls).toEqual([]);
    },
  );

  it('answers 400 for an invalid feed filter, without reading', async () => {
    const { app, calls } = recordingApp();
    const res = await app.request(`/articles/${ID}?sourceIds=not-a-uuid`);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_request' });
    expect(calls).toEqual([]);
  });

  it('answers 503 when no database is configured', async () => {
    const app = createApp({ version: 'test', checkDb: async () => 'unconfigured' });
    const res = await app.request(`/articles/${ID}`);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'unavailable' });
  });

  it('keeps contract-valid stored evidence spans, ordered by start', () => {
    // Spans from a Turkish article, stored out of order and with invalid entries mixed in.
    const stored = [
      { start: 39, end: 58, quote: 'Hükümet kararı övdü', extra: 'dropped' },
      { start: 0, end: 14, quote: 'Merkez Bankası' },
      { start: 5, end: 5, quote: 'x' },
      { start: 1, end: 2, quote: '' },
      'not a span',
    ];
    expect(evidenceSpans(stored)).toEqual([
      { start: 0, end: 14, quote: 'Merkez Bankası' },
      { start: 39, end: 58, quote: 'Hükümet kararı övdü' },
    ]);
    expect(evidenceSpans(null)).toEqual([]);
    expect(evidenceSpans({})).toEqual([]);
  });

  it('is described in the OpenAPI document', async () => {
    const { app } = recordingApp();
    const doc = (await (await app.request('/openapi.json')).json()) as {
      paths: Record<string, { get?: { responses?: Record<string, unknown> } }>;
      components: { schemas: Record<string, unknown> };
    };
    const responses = Object.keys(doc.paths['/articles/{id}']?.get?.responses ?? {});
    expect(responses.sort()).toEqual(['200', '400', '403', '404', '503']);
    expect(JSON.stringify(doc.components.schemas.ArticleDetail)).toContain('"evidence"');
    expect(JSON.stringify(doc.components.schemas.ArticleDetail)).toContain(
      '"disagreement":{"type":["number","null"]',
    );
  });

  it('returns each score with its judge disagreement, or null with one judge', async () => {
    const base = {
      confidence: 0.8,
      low: 0,
      high: 0.5,
      scorerVersion: 'blend@1.0.0+abc',
      calibrated: false,
      evidence: [],
      relative: { event: null, feed: null, outlet: null },
    };
    const scored: ArticleDetail = {
      ...article,
      scores: [
        { ...base, axis: 'economic', score: 0.25, disagreement: 0.4 },
        { ...base, axis: 'social', score: -0.1, disagreement: null },
      ],
    };
    const app = createApp({
      version: 'test',
      checkDb: async () => 'ok',
      getArticle: async () => scored,
    });
    const res = await app.request(`/articles/${ID}`);
    expect(res.status).toBe(200);
    const { scores } = ArticleDetailSchema.parse(await res.json());
    expect(scores.map((s) => s.disagreement)).toEqual([0.4, null]);
  });
});
