import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { clientAddress, envInt } from '../src/rate-limit.js';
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

  it('does not limit GET /sources', async () => {
    const app = make();
    for (let i = 0; i < 5; i++) await post(app);
    for (let i = 0; i < 5; i++) {
      const res = await app.request('/sources', { headers: { 'x-client': 'a' } });
      expect(res.status).toBe(503);
    }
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
