// CORS for local dev: the Expo web dev server (another port) calling the API directly.
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { parseCorsOrigins } from '../src/cors.js';
import type { FeedPage } from '../src/feed.js';

const EXPO_WEB = 'http://localhost:8081';

const page: FeedPage = {
  items: [
    {
      id: '7f8e9d0c-1b2a-4c3d-8e4f-5a6b7c8d9e0f',
      sourceId: '0b6f0d6e-1c1a-4a57-9a4e-6f4f0f0d2a10',
      url: 'https://ornek.example/haber',
      title: 'Merkez Bankası faiz kararını açıkladı',
      summary: 'Para Politikası Kurulu politika faizini sabit tuttu.',
      language: 'tr',
      country: 'TR',
      publishedAt: '2026-12-01T06:00:00.000Z',
      source: {
        id: '0b6f0d6e-1c1a-4a57-9a4e-6f4f0f0d2a10',
        name: 'Örnek Haber',
        url: 'https://ornek.example',
      },
      scores: [],
    },
  ],
  nextCursor: null,
};

function app(corsOrigins?: string[]) {
  return createApp({
    version: 'test',
    checkDb: async () => 'ok',
    listFeed: async () => page,
    corsOrigins,
  });
}

describe('parseCorsOrigins', () => {
  it('is empty when unset or blank', () => {
    expect(parseCorsOrigins(undefined)).toEqual([]);
    expect(parseCorsOrigins('')).toEqual([]);
    expect(parseCorsOrigins(' , ')).toEqual([]);
  });

  it('splits, trims and drops trailing slashes', () => {
    expect(parseCorsOrigins(' http://localhost:8081/, http://127.0.0.1:8081 ')).toEqual([
      'http://localhost:8081',
      'http://127.0.0.1:8081',
    ]);
  });
});

describe('CORS', () => {
  it('sends no CORS headers when no origins are configured', async () => {
    for (const corsOrigins of [undefined, []]) {
      const res = await app(corsOrigins).request('/feed', { headers: { Origin: EXPO_WEB } });
      expect(res.status).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBeNull();

      const preflight = await app(corsOrigins).request('/feed', {
        method: 'OPTIONS',
        headers: { Origin: EXPO_WEB, 'Access-Control-Request-Method': 'GET' },
      });
      expect(preflight.headers.get('access-control-allow-origin')).toBeNull();
      expect(preflight.headers.get('access-control-allow-methods')).toBeNull();
    }
  });

  it('lets an allowed origin load the feed, non-English text intact', async () => {
    const res = await app([EXPO_WEB]).request('/feed', { headers: { Origin: EXPO_WEB } });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe(EXPO_WEB);
    expect(res.headers.get('vary')).toContain('Origin');
    expect(await res.json()).toEqual(page);
  });

  it('answers the preflight for an allowed origin', async () => {
    const res = await app([EXPO_WEB]).request('/sources', {
      method: 'OPTIONS',
      headers: {
        Origin: EXPO_WEB,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(EXPO_WEB);
    expect(res.headers.get('access-control-allow-methods')).toBe('GET,HEAD,POST,PUT,PATCH,DELETE');
    expect(res.headers.get('access-control-allow-headers')).toBe('content-type');
  });

  it('does not allow an origin that is not on the list', async () => {
    const res = await app([EXPO_WEB]).request('/feed', {
      headers: { Origin: 'https://evil.example' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });
});
