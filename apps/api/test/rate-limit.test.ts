import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
// After app.js: zod must be extended with .openapi() before shared loads.
import { isSourceErrorCode } from '@unbiased/shared';
import { Hono } from 'hono';
import { clientAddress, envInt, memoryStore, rateLimit } from '../src/rate-limit.js';
import { FetchError, type PageFetcher } from '../src/sources/safe-fetch.js';

const RSS = '<rss version="2.0"><channel><title>X</title><language>tr</language></channel></rss>';

describe('POST /sources rate limit', () => {
  const fetchPage: PageFetcher = async (url) => {
    if (url !== 'https://x.example/rss') throw new FetchError('http_error', '404');
    return { url, contentType: 'application/rss+xml', body: RSS };
  };
  const make = (windowMs = 60_000) =>
    createApp({
      version: 'x',
      checkDb: async () => 'ok',
      // No store: each allowed request answers 503 without touching a database.
      fetchPage,
      sourcesRateLimit: {
        limit: 3,
        windowMs,
        clientKey: (c) => c.req.header('x-client') ?? 'anon',
      },
    });
  const post = (app: ReturnType<typeof createApp>, client = 'a') =>
    app.request('/sources', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-client': client },
      body: JSON.stringify({ url: 'https://x.example/rss', country: 'TR' }),
    });

  it('answers 429 with Retry-After on request N+1', async () => {
    const app = make();
    for (let i = 0; i < 3; i++) expect((await post(app)).status).not.toBe(429);
    const res = await post(app);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(Number(res.headers.get('retry-after'))).toBeLessThanOrEqual(60);
    expect(await res.json()).toMatchObject({ error: 'rate_limited' });
  });

  it('answers 429 with a known SourceErrorCode', async () => {
    const app = make();
    for (let i = 0; i < 3; i++) await post(app);
    const body = (await (await post(app)).json()) as { error: unknown };
    expect(isSourceErrorCode(body.error)).toBe(true);
  });

  it('keeps a separate budget per client', async () => {
    const app = make();
    for (let i = 0; i < 4; i++) await post(app, 'a');
    expect((await post(app, 'b')).status).not.toBe(429);
  });

  it('resets after the window', async () => {
    const app = make(50);
    for (let i = 0; i < 4; i++) await post(app);
    await new Promise((r) => setTimeout(r, 60));
    expect((await post(app)).status).not.toBe(429);
  });

  // infra/prod: Caddy sends the visitor's IP as the only X-Forwarded-For value and the API
  // runs with TRUST_PROXY=1 (issue #157). The Caddy side is checked by
  // infra/prod/check-client-ip.sh.
  describe('behind the prod proxy (TRUST_PROXY=1)', () => {
    const app = () =>
      createApp({
        version: 'x',
        checkDb: async () => 'ok',
        fetchPage,
        sourcesRateLimit: { limit: 3, windowMs: 60_000, clientKey: clientAddress(true) },
      });
    const postFrom = (a: ReturnType<typeof createApp>, xff: string) =>
      a.request('/sources', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': xff },
        body: JSON.stringify({ url: 'https://x.example/rss', country: 'TR' }),
      });

    it('gives two visitors separate budgets', async () => {
      const a = app();
      for (let i = 0; i < 3; i++) expect((await postFrom(a, '203.0.113.1')).status).not.toBe(429);
      expect((await postFrom(a, '203.0.113.1')).status).toBe(429);
      expect((await postFrom(a, '203.0.113.2')).status).not.toBe(429);
    });

    it('ignores hops a visitor prepends to X-Forwarded-For', async () => {
      const a = app();
      for (let i = 0; i < 4; i++) await postFrom(a, '203.0.113.1');
      expect((await postFrom(a, '6.6.6.6, 203.0.113.1')).status).toBe(429);
    });
  });

  it('does not limit GET /sources', async () => {
    const app = make();
    for (let i = 0; i < 5; i++) await post(app);
    for (let i = 0; i < 5; i++) {
      const res = await app.request('/sources', { headers: { 'x-client': 'a' } });
      expect(res.status).toBe(503);
    }
  });
});

describe('rateLimit key cap', () => {
  const make = (maxKeys: number) => {
    const t = 1_000;
    const limiter = memoryStore({ now: () => t, maxKeys });
    const app = new Hono();
    app.use(
      '*',
      rateLimit({
        limit: 1,
        windowMs: 60_000,
        clientKey: (c) => c.req.query('k') ?? 'anon',
        store: limiter,
      }),
    );
    app.get('/', (c) => c.text('ok'));
    const hit = (client: string) => app.request(`/?k=${encodeURIComponent(client)}`);
    return { limiter, hit };
  };

  it('never tracks more than maxKeys clients, even when all windows are live', async () => {
    const { limiter, hit } = make(5);
    for (let i = 0; i < 20; i++) {
      expect((await hit(`client-${i}`)).status).toBe(200);
      expect(limiter.size()).toBeLessThanOrEqual(5);
    }
    expect(limiter.size()).toBe(5);
  });

  it('evicts the oldest window first', async () => {
    const { hit } = make(2);
    // Non-ASCII client keys: a custom clientKey may return any string.
    expect((await hit('istanbul-ı')).status).toBe(200);
    expect((await hit('istanbul-ı')).status).toBe(429);
    expect((await hit('ankara-ş')).status).toBe(200);
    expect((await hit('ankara-ş')).status).toBe(429);
    await hit('izmir-ğ'); // Cap reached: 'istanbul-ı' (oldest) is evicted.
    expect((await hit('istanbul-ı')).status).toBe(200);
    expect((await hit('izmir-ğ')).status).toBe(429); // Newer windows are kept.
  });

  it.each([0, -3])('treats maxKeys %i as a cap of 1', async (maxKeys) => {
    const { limiter, hit } = make(maxKeys);
    expect((await hit('a')).status).toBe(200);
    expect(limiter.size()).toBe(1);
    expect((await hit('a')).status).toBe(429); // The one tracked window is kept.
    expect((await hit('b')).status).toBe(200); // Evicts 'a'.
    expect(limiter.size()).toBe(1);
    expect((await hit('a')).status).toBe(200); // 'a' got a fresh budget.
    expect(limiter.size()).toBe(1);
  });
});

describe('clientAddress', () => {
  const app = (trust: boolean) => {
    const a = createApp({ version: 'x', checkDb: async () => 'ok' });
    a.get('/who', (c) => c.text(clientAddress(trust)(c)));
    return a;
  };
  const who = async (trust: boolean, xff?: string) => {
    const res = await app(trust).request('/who', {
      headers: xff ? { 'x-forwarded-for': xff } : {},
    });
    return res.text();
  };

  it('uses the last X-Forwarded-For hop only when the proxy is trusted', async () => {
    expect(await who(true, '1.2.3.4, 5.6.7.8')).toBe('5.6.7.8');
    expect(await who(false, '1.2.3.4')).toBe('unknown');
  });
});

describe('envInt', () => {
  it('reads positive integers and falls back otherwise', () => {
    expect(envInt('5', 10)).toBe(5);
    expect(envInt(undefined, 10)).toBe(10);
    expect(envInt('', 10)).toBe(10);
    expect(envInt('0', 10)).toBe(10);
    expect(envInt('abc', 10)).toBe(10);
    expect(envInt('1.5', 10)).toBe(10);
  });
});
