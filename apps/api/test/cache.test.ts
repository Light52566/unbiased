// Cache headers: the shared corpus is CDN-cacheable for signed-out readers, everything
// per-user is private.
import { describe, expect, it } from 'vitest';
import { createApp, type AppDeps } from '../src/app.js';
import {
  DEFAULT_CACHE_CONTROL,
  PERSONAL_CACHE_CONTROL,
  PUBLIC_CACHE_CONTROL,
} from '../src/cache.js';
import { as, bearerAuth, memoryListStore } from './lists-fixtures.js';

const EVENT_ID = '3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c';
const MERGED_ID = '0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e';
const ARTICLE_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

// The handlers don't validate responses, so minimal bodies are enough here.
const deps: AppDeps = {
  version: 'test',
  checkDb: async () => 'ok',
  listFeed: async () => ({ items: [], nextCursor: null }),
  listEvents: async () => ({
    items: [
      {
        id: EVENT_ID,
        title: 'Merkez Bankası faiz kararı',
        articleCount: 2,
        sourceCount: 2,
        firstSeenAt: '2026-12-07T09:00:00.000Z',
        lastSeenAt: '2026-12-08T09:00:00.000Z',
      },
    ],
    nextCursor: null,
  }),
  getEvent: async (id) =>
    id === MERGED_ID
      ? { movedTo: EVENT_ID }
      : id === EVENT_ID
        ? ({ id, title: 'Merkez Bankası faiz kararı' } as never)
        : undefined,
  getArticle: async (id) =>
    id === ARTICLE_ID ? ({ id, title: 'Faiz kararı', language: 'tr' } as never) : undefined,
  auth: bearerAuth(),
  lists: memoryListStore([]),
};
const app = createApp(deps);

const PUBLIC_READS = ['/feed', '/events', `/events/${EVENT_ID}`, `/articles/${ARTICLE_ID}`];

describe('public reads', () => {
  it.each(PUBLIC_READS)('%s is public and has an ETag when signed out', async (path) => {
    const res = await app.request(path);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe(PUBLIC_CACHE_CONTROL);
    expect(res.headers.get('etag')).toMatch(/^"[0-9a-f]+"$/);
    expect(res.headers.get('vary')).toMatch(/Cookie, Authorization/);
  });

  it.each(PUBLIC_READS)('%s is private when signed in', async (path) => {
    const res = await app.request(path, { headers: as('ayse') });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe(PERSONAL_CACHE_CONTROL);
    expect(res.headers.get('cache-control')).not.toMatch(/public|s-maxage/);
  });

  describe('when the session lookup fails', () => {
    const failing = createApp({
      ...deps,
      auth: {
        ...bearerAuth(),
        getSession: async () => {
          throw new Error('session store down');
        },
      },
    });

    it.each([
      ['a session cookie', { cookie: 'better-auth.session_token=abc' }],
      ['an Authorization header', { authorization: 'Bearer ayse' }],
    ])('is private for a request with %s', async (_, headers) => {
      const res = await failing.request('/feed', { headers });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe(PERSONAL_CACHE_CONTROL);
    });

    it('is still public for a request with no cookie or Authorization', async () => {
      const res = await failing.request('/feed');
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe(PUBLIC_CACHE_CONTROL);
    });
  });

  it('answers 304 with the cache headers for a matching If-None-Match', async () => {
    const first = await app.request('/events?languages=tr');
    const tag = first.headers.get('etag')!;
    const res = await app.request('/events?languages=tr', { headers: { 'if-none-match': tag } });
    expect(res.status).toBe(304);
    expect(res.headers.get('etag')).toBe(tag);
    expect(res.headers.get('cache-control')).toBe(PUBLIC_CACHE_CONTROL);
    expect(await res.text()).toBe('');
  });

  it('gives a different ETag when the body differs', async () => {
    const a = await app.request('/feed');
    const b = await app.request('/events');
    expect(a.headers.get('etag')).not.toBe(b.headers.get('etag'));
  });

  it("lets shared caches keep a merged event's redirect", async () => {
    const res = await app.request(`/events/${MERGED_ID}`);
    expect(res.status).toBe(301);
    expect(res.headers.get('cache-control')).toBe(PUBLIC_CACHE_CONTROL);
  });

  it.each([
    ['an invalid request', '/feed?limit=0', 400],
    ['an unknown event', `/events/${ARTICLE_ID}`, 404],
    ['an unknown article', `/articles/${EVENT_ID}`, 404],
  ])('never stores %s', async (_, path, status) => {
    const res = await app.request(path);
    expect(res.status).toBe(status);
    expect(res.headers.get('cache-control')).toBe(DEFAULT_CACHE_CONTROL);
    expect(res.headers.get('etag')).toBeNull();
  });

  it('never stores a 503 without a database', async () => {
    const bare = createApp({ version: 'test', checkDb: async () => 'unconfigured' });
    const res = await bare.request('/feed');
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe(DEFAULT_CACHE_CONTROL);
  });
});

describe('per-user responses', () => {
  it.each(['/lists', '/me/settings', '/health'])('%s is private and never stored', async (path) => {
    const res = await app.request(path, { headers: as('ayse') });
    expect(res.headers.get('cache-control')).toBe(DEFAULT_CACHE_CONTROL);
  });

  it('a 401 for a signed-out reader is never stored', async () => {
    const res = await app.request('/lists');
    expect(res.status).toBe(401);
    expect(res.headers.get('cache-control')).toBe(DEFAULT_CACHE_CONTROL);
  });
});
