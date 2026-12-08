import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  ApiError,
  articleQueryKey,
  createApiClient,
  feedQueryKey,
  feedSearchParams,
  type ArticleDetail,
  type FeedPage,
} from './index.ts';

const PAGE: FeedPage = {
  items: [
    {
      id: '3f2b8c1e-5d4a-4c6b-9e7f-1a2b3c4d5e6f',
      sourceId: '0b6f0d6e-1c1a-4a57-9a4e-6f4f0f0d2a10',
      url: 'https://example.com.tr/haber/1',
      title: 'Merkez Bankası faiz kararını açıkladı',
      summary: null,
      language: 'tr',
      country: 'TR',
      publishedAt: '2026-12-07T09:00:00.000Z',
    },
  ],
  nextCursor: 'abc',
};

function recordingFetch(response: () => Response) {
  const urls: string[] = [];
  const fetchFn = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return response();
  }) as typeof fetch;
  return { urls, fetchFn };
}

describe('feedSearchParams', () => {
  test('joins lists with commas and maps the date range to from/to', () => {
    const params = feedSearchParams({
      filter: {
        countries: ['US', 'TR'],
        languages: ['en', 'tr'],
        dateRange: { from: '2026-12-01T00:00:00Z' },
      },
      cursor: 'xyz',
      limit: 10,
    });
    assert.equal(
      params.toString(),
      'countries=US%2CTR&languages=en%2Ctr&from=2026-12-01T00%3A00%3A00Z&limit=10&cursor=xyz',
    );
  });

  test('an empty filter gives an empty query', () => {
    assert.equal(feedSearchParams({}).toString(), '');
  });
});

describe('feedQueryKey', () => {
  test('equal filters give equal keys', () => {
    assert.deepEqual(feedQueryKey({ countries: ['TR'] }), feedQueryKey({ countries: ['TR'] }));
    assert.deepEqual(feedQueryKey(), ['feed', {}]);
  });
});

describe('createApiClient().getArticle', () => {
  const ARTICLE: ArticleDetail = {
    ...PAGE.items[0]!,
    summary: 'Kurul politika faizini sabit tuttu.',
    source: {
      id: '0b6f0d6e-1c1a-4a57-9a4e-6f4f0f0d2a10',
      name: 'Örnek Haber',
      url: 'https://example.com.tr/',
    },
  };

  test('calls /articles/{id} under the base URL and returns the parsed article', async () => {
    const { urls, fetchFn } = recordingFetch(() => Response.json(ARTICLE));
    const client = createApiClient({ baseUrl: 'https://example.org/api/', fetch: fetchFn });

    assert.deepEqual(await client.getArticle(ARTICLE.id), ARTICLE);
    assert.deepEqual(urls, [`https://example.org/api/articles/${ARTICLE.id}`]);
  });

  test('encodes the id into one path segment', async () => {
    const { urls, fetchFn } = recordingFetch(() => Response.json(ARTICLE));
    const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });

    await client.getArticle('../feed?x=1');
    assert.deepEqual(urls, ['http://localhost:3000/articles/..%2Ffeed%3Fx%3D1']);
  });

  test('throws ApiError with status 404 for a missing article', async () => {
    const { fetchFn } = recordingFetch(() =>
      Response.json({ error: 'not_found' }, { status: 404 }),
    );
    const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });

    await assert.rejects(
      client.getArticle(ARTICLE.id),
      (err) => err instanceof ApiError && err.status === 404,
    );
  });

  test('throws ApiError when the body has no source', async () => {
    const { fetchFn } = recordingFetch(() => Response.json(PAGE.items[0]));
    const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });

    await assert.rejects(client.getArticle(ARTICLE.id), ApiError);
  });
});

describe('articleQueryKey', () => {
  test('is keyed by id', () => {
    assert.deepEqual(articleQueryKey('a'), ['article', 'a']);
  });
});

describe('createApiClient().getFeed', () => {
  test('calls /feed under the base URL and returns the parsed page', async () => {
    const { urls, fetchFn } = recordingFetch(() => Response.json(PAGE));
    const client = createApiClient({ baseUrl: 'https://example.org/api/', fetch: fetchFn });

    const page = await client.getFeed({ filter: { languages: ['tr'] }, cursor: 'c1' });

    assert.deepEqual(page, PAGE);
    assert.deepEqual(urls, ['https://example.org/api/feed?languages=tr&cursor=c1']);
  });

  test('throws ApiError with the status on an error response', async () => {
    const { fetchFn } = recordingFetch(() => new Response('{}', { status: 503 }));
    const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });

    await assert.rejects(client.getFeed(), (err) => err instanceof ApiError && err.status === 503);
  });

  test('throws ApiError when the body does not match the schema', async () => {
    const { fetchFn } = recordingFetch(() => Response.json({ items: [{ id: 1 }] }));
    const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });

    await assert.rejects(client.getFeed(), ApiError);
  });

  test('wraps network failures in ApiError without a status', async () => {
    const fetchFn = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });

    await assert.rejects(
      client.getFeed(),
      (err) => err instanceof ApiError && err.status === undefined,
    );
  });
});
