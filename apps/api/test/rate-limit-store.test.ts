import { afterAll, describe, expect, it } from 'vitest';
import { createApp, type AppDeps } from '../src/app.js';
import { Redis } from 'ioredis';
import { memoryStore, redisStore, type RateLimitStore } from '../src/rate-limit.js';
import { as, bearerAuth } from './lists-fixtures.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** An app whose POST /score answers 503 (no worker) unless rate limited. */
const makeApp = (extra: Partial<AppDeps> = {}) =>
  createApp({
    version: 'x',
    checkDb: async () => 'ok',
    auth: bearerAuth(),
    scoreRateLimit: { limit: 100, clientKey: () => 'one-address' },
    scoreUserRateLimit: { limit: 2 },
    ...extra,
  });
const score = (app: ReturnType<typeof createApp>, user?: string) =>
  app.request('/score', {
    method: 'POST',
    headers: user ? as(user) : { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Merkez bankası faizi sabit tuttu.', country: 'TR' }),
  });

describe('per-reader limits on POST /score', () => {
  it('limits each signed-in reader on their own budget', async () => {
    const app = makeApp();
    expect((await score(app, 'ayse')).status).not.toBe(429);
    expect((await score(app, 'ayse')).status).not.toBe(429);
    const res = await score(app, 'ayse');
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ error: 'rate_limited' });
    // Same address, another reader: a separate budget.
    expect((await score(app, 'mehmet')).status).not.toBe(429);
  });

  it('leaves anonymous requests to the per-address limit', async () => {
    const app = makeApp();
    for (let i = 0; i < 5; i++) expect((await score(app)).status).not.toBe(429);
  });

  it('still applies the per-address limit to signed-in readers', async () => {
    const app = makeApp({
      scoreRateLimit: { limit: 1, clientKey: () => 'one-address' },
      scoreUserRateLimit: { limit: 100 },
    });
    expect((await score(app, 'ayse')).status).not.toBe(429);
    expect((await score(app, 'mehmet')).status).toBe(429);
  });

  it("resets a reader's budget after the window", async () => {
    const app = makeApp({ scoreUserRateLimit: { limit: 1, windowMs: 50 } });
    await score(app, 'ayse');
    const res = await score(app, 'ayse');
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBe(1);
    await sleep(70);
    expect((await score(app, 'ayse')).status).not.toBe(429);
  });

  it('shares windows between API processes through the store', async () => {
    const store = memoryStore();
    const first = makeApp({ rateLimitStore: store });
    const second = makeApp({ rateLimitStore: store });
    await score(first, 'ayse');
    await score(second, 'ayse');
    expect((await score(first, 'ayse')).status).toBe(429);
  });
});

describe('redisStore fallback', () => {
  it('counts in the fallback store when Redis fails', async () => {
    const errors: unknown[] = [];
    const store = redisStore(
      { eval: () => Promise.reject(new Error('ECONNREFUSED')) },
      { onError: (e) => errors.push(e) },
    );
    expect(await store.hit('k', 60_000)).toMatchObject({ count: 1 });
    expect(await store.hit('k', 60_000)).toMatchObject({ count: 2 });
    expect(errors).toHaveLength(2);
  });
});

// CI's node job provides Redis via REDIS_URL.
const redisUrl = process.env.REDIS_URL;
describe.skipIf(!redisUrl)('redisStore against Redis', () => {
  const redis = new Redis(redisUrl ?? '', { maxRetriesPerRequest: 1 });
  const prefix = `test:${process.pid}:${Date.now()}:`;
  const store: RateLimitStore = redisStore(redis, {
    prefix,
    onError: (e) => {
      throw e;
    },
  });
  afterAll(async () => {
    const keys = await redis.keys(`${prefix}*`);
    if (keys.length) await redis.del(...keys);
    await redis.quit();
  });

  it('counts hits and reports the time left in the window', async () => {
    expect(await store.hit('a', 60_000)).toMatchObject({ count: 1 });
    const second = await store.hit('a', 60_000);
    expect(second.count).toBe(2);
    expect(second.resetMs).toBeGreaterThan(59_000);
    expect(second.resetMs).toBeLessThanOrEqual(60_000);
    expect(await store.hit('b', 60_000)).toMatchObject({ count: 1 });
  });

  it('starts a new window once the old one expires', async () => {
    await store.hit('short', 50);
    expect(await store.hit('short', 50)).toMatchObject({ count: 2 });
    await sleep(80);
    expect(await store.hit('short', 50)).toMatchObject({ count: 1 });
  });

  it('repairs a counter that lost its expiry', async () => {
    await redis.set(`${prefix}stuck`, '99');
    const hit = await store.hit('stuck', 1_000);
    expect(hit.count).toBe(100);
    expect(await redis.pttl(`${prefix}stuck`)).toBeGreaterThan(0);
  });

  it('limits POST /score across two API processes', async () => {
    const first = makeApp({ rateLimitStore: store });
    const second = makeApp({ rateLimitStore: store });
    const reader = `ayse-${Date.now()}`;
    await score(first, reader);
    await score(second, reader);
    expect((await score(first, reader)).status).toBe(429);
  });
});
