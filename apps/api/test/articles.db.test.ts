// GET /articles/{id} against a real Postgres (CI service, or the compose database),
// migrated by @unbiased/db. Skipped when DATABASE_URL is not set.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { ArticleDetailSchema, makeGetArticle } from '../src/articles.js';
import { connect, type Sql } from '../src/db.js';

const url = process.env.DATABASE_URL;

describe.skipIf(!url)('GET /articles/{id} on Postgres', () => {
  let sql: Sql;
  let app: ReturnType<typeof createApp>;
  const run = `${process.pid}-${Date.now()}`;
  const base = `https://article-test.example/${run}`;
  let sourceId = '';
  let articleId = '';

  beforeAll(async () => {
    sql = connect(url)!;
    app = createApp({
      version: 'test',
      checkDb: async () => 'ok',
      getArticle: makeGetArticle(sql),
    });
    const [source] = await sql<{ id: string }[]>`
      insert into sources (name, url, country, language)
      values ('Örnek Haber', ${`${base}/`}, 'TR', 'tr')
      returning id`;
    sourceId = source!.id;
    const [article] = await sql<{ id: string }[]>`
      insert into articles (source_id, url, title, summary, language, country, published_at)
      values (${sourceId}, ${`${base}/haber/1`}, 'Merkez Bankası faiz kararını açıkladı',
        'Kurul politika faizini sabit tuttu.', 'tr', 'TR', '2026-12-01T09:00:00+03:00')
      returning id`;
    articleId = article!.id;
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`delete from sources where url like ${`${base}/%`}`;
    await sql.end({ timeout: 1 });
  });

  it('returns the article and its source name', async () => {
    const res = await app.request(`/articles/${articleId}`);
    expect(res.status).toBe(200);
    expect(ArticleDetailSchema.parse(await res.json())).toEqual({
      id: articleId,
      sourceId,
      url: `${base}/haber/1`,
      title: 'Merkez Bankası faiz kararını açıkladı',
      summary: 'Kurul politika faizini sabit tuttu.',
      language: 'tr',
      country: 'TR',
      publishedAt: '2026-12-01T06:00:00.000Z',
      source: { id: sourceId, name: 'Örnek Haber', url: `${base}/` },
    });
  });

  it('answers 404 for an id with no article', async () => {
    const res = await app.request('/articles/00000000-0000-4000-8000-000000000000');
    expect(res.status).toBe(404);
  });
});
