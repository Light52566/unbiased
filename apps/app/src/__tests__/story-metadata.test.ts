import path from 'node:path';

import type { ArticleDetail } from '@unbiased/shared';
import type { Metadata } from 'expo-router/server';
import type { ReactNode } from 'react';

import { generateMetadata } from '@/app/story/[id]';
import {
  genericMetadata,
  loadStoryMetadata,
  StoryMetadataCache,
  storyMetadata,
  storyMetadataCache,
} from '@/story/metadata';

const ID = '11111111-1111-4111-8111-111111111111';
const API = 'http://api:3000';

const turkish: ArticleDetail = {
  id: ID,
  sourceId: '22222222-2222-4222-8222-222222222222',
  url: 'https://example.com.tr/haber',
  title: 'İstanbul\'da "şeffaflık" <script>alert(1)</script> & Çağrı',
  summary: 'Öğrenciler ışık & su için </title><meta name="x"> eylem yaptı.',
  language: 'tr',
  country: 'TR',
  publishedAt: '2026-12-01T09:00:00+03:00',
  source: {
    id: '22222222-2222-4222-8222-222222222222',
    name: 'Örnek Gazete',
    url: 'https://example.com.tr',
  },
  scores: [],
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * The `<head>` HTML Expo Router's server renders for these metadata, using the same
 * serializer the server uses (it is a dependency of expo-router, not of the app).
 */
function renderHead(metadata: Metadata): string {
  const routerDir = path.dirname(require.resolve('expo-router/package.json'));
  const serializePath = require.resolve('@expo/router-server/build/utils/metadata/serialize', {
    paths: [routerDir],
  });
  const { serializeMetadataToReact } = jest.requireActual<{
    serializeMetadataToReact(metadata: Metadata): ReactNode[];
  }>(serializePath);
  // The app has no @types/react-dom; this is the one call the test needs.
  const { renderToStaticMarkup } = jest.requireActual<{
    renderToStaticMarkup(node: ReactNode): string;
  }>('react-dom/server');
  return renderToStaticMarkup(serializeMetadataToReact(metadata));
}

describe('storyMetadata', () => {
  it('puts the title and summary of a Turkish story in og: and twitter: tags', () => {
    const metadata = storyMetadata(turkish);
    expect(metadata.openGraph).toMatchObject({
      title: turkish.title,
      description: turkish.summary,
      type: 'article',
      locale: 'tr_TR',
      siteName: 'Unbiased',
    });
    expect(metadata.twitter).toMatchObject({ title: turkish.title, description: turkish.summary });
  });

  it('escapes every tag value in the rendered HTML', () => {
    const html = renderHead(storyMetadata(turkish));
    expect(html).toContain(
      '<meta property="og:title" content="İstanbul&#x27;da &quot;şeffaflık&quot; &lt;script&gt;alert(1)&lt;/script&gt; &amp; Çağrı"/>',
    );
    expect(html).toContain(
      '<meta name="twitter:description" content="Öğrenciler ışık &amp; su için &lt;/title&gt;&lt;meta name=&quot;x&quot;&gt; eylem yaptı."/>',
    );
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<meta name="x">');
    // The only </title> is the one that closes the real title.
    expect(html.match(/<\/title>/g)).toHaveLength(1);
  });

  it('leaves the description out when the story has no summary', () => {
    const metadata = storyMetadata({ ...turkish, summary: '  ' });
    expect(metadata.description).toBeUndefined();
    expect(renderHead(metadata)).not.toContain('description');
  });

  it('shortens long summaries', () => {
    const metadata = storyMetadata({ ...turkish, summary: 'ç'.repeat(1000) });
    expect(metadata.description).toHaveLength(300);
    expect(metadata.description?.endsWith('…')).toBe(true);
  });
});

describe('loadStoryMetadata', () => {
  it('reads the story from the internal API', async () => {
    const fetchMock = jest.fn(async () => json(turkish));
    const metadata = await loadStoryMetadata(ID, { apiUrl: API, fetch: fetchMock });
    expect(fetchMock).toHaveBeenCalledWith(`${API}/articles/${ID}`, expect.anything());
    expect(metadata).toEqual(storyMetadata(turkish));
  });

  it.each([
    ['an unknown id', async () => json({ error: 'not_found' }, 404)],
    ['an API error', async () => json({ error: 'internal' }, 500)],
    [
      'an unreachable API',
      async (): Promise<Response> => Promise.reject(new TypeError('fetch failed')),
    ],
    ['an unexpected body', async () => json({ id: ID })],
  ])('falls back to the generic tags for %s', async (_case, impl) => {
    const metadata = await loadStoryMetadata(ID, { apiUrl: API, fetch: jest.fn(impl) });
    expect(metadata).toBe(genericMetadata);
  });

  it('falls back when the API is too slow', async () => {
    const hang = jest.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const metadata = await loadStoryMetadata(ID, { apiUrl: API, fetch: hang, timeoutMs: 10 });
    expect(metadata).toBe(genericMetadata);
  });

  it('does not call the API without an id or API_INTERNAL_URL', async () => {
    const fetchMock = jest.fn(async () => json(turkish));
    expect(await loadStoryMetadata(' ', { apiUrl: API, fetch: fetchMock })).toBe(genericMetadata);
    expect(await loadStoryMetadata(ID, { apiUrl: undefined, fetch: fetchMock })).toBe(
      genericMetadata,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('loadStoryMetadata with a cache', () => {
  function setup(options: { ttlMs?: number; failureTtlMs?: number; maxEntries?: number } = {}) {
    let time = 0;
    const clock = {
      advance: (ms: number) => {
        time += ms;
      },
    };
    const cache = new StoryMetadataCache({ ...options, now: () => time });
    return { cache, clock };
  }

  it('makes one API call for repeated requests within the TTL', async () => {
    const { cache, clock } = setup({ ttlMs: 1000 });
    const fetchMock = jest.fn(async () => json(turkish));
    const first = await loadStoryMetadata(ID, { apiUrl: API, fetch: fetchMock, cache });
    clock.advance(999);
    const second = await loadStoryMetadata(ID, { apiUrl: API, fetch: fetchMock, cache });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(first).toEqual(storyMetadata(turkish));
    expect(second).toBe(first);
  });

  it('shares one API call between concurrent requests', async () => {
    const { cache } = setup();
    const fetchMock = jest.fn(async () => json(turkish));
    const results = await Promise.all([
      loadStoryMetadata(ID, { apiUrl: API, fetch: fetchMock, cache }),
      loadStoryMetadata(ID, { apiUrl: API, fetch: fetchMock, cache }),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results[1]).toBe(results[0]);
  });

  it('calls the API again once the TTL has passed', async () => {
    const { cache, clock } = setup({ ttlMs: 1000 });
    const fetchMock = jest.fn(async () => json(turkish));
    await loadStoryMetadata(ID, { apiUrl: API, fetch: fetchMock, cache });
    clock.advance(1000);
    await loadStoryMetadata(ID, { apiUrl: API, fetch: fetchMock, cache });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps a failure only for the short failure TTL', async () => {
    const { cache, clock } = setup({ ttlMs: 60_000, failureTtlMs: 100 });
    const fetchMock = jest
      .fn<Promise<Response>, []>()
      .mockResolvedValueOnce(json({ error: 'internal' }, 500))
      .mockResolvedValue(json(turkish));
    expect(await loadStoryMetadata(ID, { apiUrl: API, fetch: fetchMock, cache })).toBe(
      genericMetadata,
    );
    clock.advance(50);
    expect(await loadStoryMetadata(ID, { apiUrl: API, fetch: fetchMock, cache })).toBe(
      genericMetadata,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    clock.advance(50);
    expect(await loadStoryMetadata(ID, { apiUrl: API, fetch: fetchMock, cache })).toEqual(
      storyMetadata(turkish),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('drops the least recently used id beyond maxEntries', async () => {
    const { cache } = setup({ maxEntries: 2 });
    const fetchMock = jest.fn(async () => json(turkish));
    const load = (id: string) => loadStoryMetadata(id, { apiUrl: API, fetch: fetchMock, cache });
    await load('a');
    await load('b');
    await load('a'); // hit: 'a' becomes most recent
    await load('c'); // evicts 'b'
    expect(cache.size).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await load('a');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await load('b');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

describe('story route generateMetadata', () => {
  const env = process.env.API_INTERNAL_URL;
  const realFetch = globalThis.fetch;
  afterEach(() => {
    process.env.API_INTERNAL_URL = env;
    globalThis.fetch = realFetch;
  });

  it('uses API_INTERNAL_URL and the first id param', async () => {
    process.env.API_INTERNAL_URL = API;
    const fetchMock = jest.fn(async () => json(turkish));
    globalThis.fetch = fetchMock;
    const metadata = await generateMetadata(undefined, { id: [ID, 'other'] });
    expect(fetchMock).toHaveBeenCalledWith(`${API}/articles/${ID}`, expect.anything());
    expect(metadata).toEqual(storyMetadata(turkish));
  });

  it.each([
    ['a random word', 'robots.txt'],
    ['a number', '12345'],
    ['a uuid with extra text', `${ID}x`],
    ['a path traversal', '../admin'],
  ])('answers %s with the generic tags, no API call and no cache entry', async (_case, id) => {
    process.env.API_INTERNAL_URL = API;
    const fetchMock = jest.fn(async () => json(turkish));
    globalThis.fetch = fetchMock;
    const sizeBefore = storyMetadataCache.size;
    expect(await generateMetadata(undefined, { id })).toBe(genericMetadata);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(storyMetadataCache.size).toBe(sizeBefore);
  });

  it('caches a valid id it has not seen before', async () => {
    process.env.API_INTERNAL_URL = API;
    const otherId = '33333333-3333-4333-8333-333333333333';
    const fetchMock = jest.fn(async () => json({ ...turkish, id: otherId }));
    globalThis.fetch = fetchMock;
    const sizeBefore = storyMetadataCache.size;
    const metadata = await generateMetadata(undefined, { id: otherId });
    expect(fetchMock).toHaveBeenCalledWith(`${API}/articles/${otherId}`, expect.anything());
    expect(metadata).toEqual(storyMetadata({ ...turkish, id: otherId }));
    expect(storyMetadataCache.size).toBe(sizeBefore + 1);
  });
});
