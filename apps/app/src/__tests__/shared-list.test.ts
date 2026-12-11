import type { SharedList } from '@unbiased/shared';

import { GET } from '@/app/shared/[token]+api';
import { pickLocale, renderSharedList, sharedListResponse } from '@/lists/sharedPage';

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz012-_9';
const API = 'http://api:3000';
const ARTICLE = '11111111-1111-4111-8111-111111111111';

const list: SharedList = {
  name: 'Seçim <b>haberleri</b> & "notlar"',
  isDefault: false,
  updatedAt: '2026-12-07T09:00:00.000Z',
  items: [
    {
      article: {
        id: ARTICLE,
        url: 'https://example.com.tr/haber',
        title: 'İstanbul\'da "şeffaflık" <script>alert(1)</script>',
        language: 'tr',
        country: 'TR',
        publishedAt: '2026-12-01T09:00:00.000Z',
        source: { id: '22222222-2222-4222-8222-222222222222', name: 'Örnek Gazete' },
      },
      addedAt: '2026-12-07T09:00:00.000Z',
    },
  ],
};

function apiFetch(status: number, body: unknown = list) {
  const urls: string[] = [];
  const fetchFn = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { urls, fetchFn };
}

describe('pickLocale', () => {
  it("takes the visitor's first supported language by weight", () => {
    expect(pickLocale('tr-TR,tr;q=0.9,en;q=0.8')).toBe('tr');
    expect(pickLocale('de-DE,en;q=0.5,tr;q=0.7')).toBe('tr');
    expect(pickLocale('de, fr;q=0.5')).toBe('en');
    expect(pickLocale(null)).toBe('en');
  });
});

describe('renderSharedList', () => {
  it('renders the list in Turkish and escapes every value from the API', () => {
    const html = renderSharedList(list, 'tr');
    expect(html).toContain('<html lang="tr">');
    expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(html).toContain('<h1>Seçim &lt;b&gt;haberleri&lt;/b&gt; &amp; &quot;notlar&quot;</h1>');
    expect(html).toContain(
      `<a href="/story/${ARTICLE}">İstanbul&#39;da &quot;şeffaflık&quot; &lt;script&gt;alert(1)&lt;/script&gt;</a>`,
    );
    expect(html).toContain('1 haber');
    expect(html).toContain('Örnek Gazete');
    expect(html).not.toContain('<script>');
  });

  it('shows the default list under its localized name and an empty list as empty', () => {
    const html = renderSharedList({ ...list, isDefault: true, items: [] }, 'en');
    expect(html).toContain('<h1>Saved</h1>');
    expect(html).toContain('0 stories');
    expect(html).toContain('This list has no stories yet.');
  });
});

describe('GET /shared/<token>', () => {
  it('renders the shared list on the server, uncached and not indexed', async () => {
    const { urls, fetchFn } = apiFetch(200);
    const res = await sharedListResponse(TOKEN, {
      apiUrl: API,
      acceptLanguage: 'tr',
      fetch: fetchFn,
    });
    expect(urls).toEqual([`${API}/shared/lists/${TOKEN}`]);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(await res.text()).toContain('Örnek Gazete');
  });

  it('answers 404 once the link is revoked', async () => {
    const { fetchFn } = apiFetch(404, { error: 'not_found', message: 'gone' });
    const res = await sharedListResponse(TOKEN, {
      apiUrl: API,
      acceptLanguage: 'en',
      fetch: fetchFn,
    });
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('This link does not work.');
  });

  it('answers 404 to a malformed token without calling the API', async () => {
    const { urls, fetchFn } = apiFetch(200);
    for (const token of [undefined, 'short', `${TOKEN.slice(1)}/`]) {
      const res = await sharedListResponse(token, {
        apiUrl: API,
        acceptLanguage: null,
        fetch: fetchFn,
      });
      expect(res.status).toBe(404);
    }
    expect(urls).toEqual([]);
  });

  it('answers 503 when the API is down or not configured', async () => {
    const { fetchFn } = apiFetch(500, { error: 'internal' });
    const down = await sharedListResponse(TOKEN, {
      apiUrl: API,
      acceptLanguage: 'tr',
      fetch: fetchFn,
    });
    expect(down.status).toBe(503);
    expect(await down.text()).toContain('Liste yüklenemedi.');
    const unset = await sharedListResponse(TOKEN, { apiUrl: undefined, acceptLanguage: null });
    expect(unset.status).toBe(503);
  });

  it('is wired to the route with the token from the path', async () => {
    const before = process.env.API_INTERNAL_URL;
    delete process.env.API_INTERNAL_URL;
    try {
      const res = await GET(new Request(`http://web/shared/${TOKEN}`), { token: 'short' });
      expect(res.status).toBe(404);
    } finally {
      if (before !== undefined) process.env.API_INTERNAL_URL = before;
    }
  });
});
