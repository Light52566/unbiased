import path from 'node:path';

import type { ArticleDetail } from '@unbiased/shared';
import type { Metadata } from 'expo-router/server';
import type { ReactNode } from 'react';

import { generateMetadata } from '@/app/story/[id]';
import { genericMetadata, loadStoryMetadata, storyMetadata } from '@/story/metadata';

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
});
