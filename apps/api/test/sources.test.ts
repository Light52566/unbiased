import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
// app.js first: it loads @hono/zod-openapi, which must extend zod before shared schemas load.
import { buildOpenApiDocument, createApp } from '../src/app.js';
import { SOURCE_ERROR_CODES, type Source } from '@unbiased/shared';
import { ApiErrorSchema } from '../src/sources/routes.js';
import {
  discoverFeed,
  DiscoveryError,
  DiscoveryTimeoutError,
  findFeedLinks,
  normalizeLanguage,
  readFeedMeta,
  sameSite,
} from '../src/sources/discover.js';
import {
  createSafeFetcher,
  FetchError,
  type FetchedPage,
  type PageFetcher,
} from '../src/sources/safe-fetch.js';
import type { NewUserSource, SourceStore } from '../src/sources/store.js';

const RSS_EN = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>Example News &amp; Views</title>
  <link>https://news.example.com/</link>
  <language>en-us</language>
  <item><title>First story</title><link>https://news.example.com/a</link></item>
</channel></rss>`;

const ATOM_TR = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="tr">
  <title><![CDATA[Örnek Gazete – Gündem]]></title>
  <link rel="self" href="https://gazete.example.com.tr/atom.xml"/>
  <link href="https://gazete.example.com.tr/"/>
  <entry><title>Haber başlığı</title></entry>
</feed>`;

const HTML_WITH_LINK = `<!doctype html><html lang="en"><head>
  <title>Example News</title>
  <link rel="stylesheet" href="/style.css">
  <link rel="alternate" type="application/rss+xml" title="RSS" href="/rss/latest.xml">
</head><body>Hello</body></html>`;

const HTML_NO_LINK = '<!doctype html><html><head><title>Blog</title></head><body></body></html>';

/** Fetcher that serves a fixed map of URLs and 404s everything else. */
function fakeFetcher(pages: Record<string, Omit<FetchedPage, 'url'> & { url?: string }>) {
  const calls: string[] = [];
  const fetchPage: PageFetcher = async (url) => {
    calls.push(url);
    const page = pages[url];
    if (!page) throw new FetchError('http_error', 'Upstream answered 404');
    return { url, ...page };
  };
  return { fetchPage, calls };
}

const page = (body: string, contentType = 'text/html') => ({ body, contentType });

class MemoryStore implements SourceStore {
  rows: (Source & { feedUrl: string | null })[] = [];
  async list({ country, language }: { country?: string; language?: string }) {
    return this.rows
      .filter((r) => (!country || r.country === country) && (!language || r.language === language))
      .map(({ feedUrl: _feedUrl, ...s }) => s);
  }
  async findByUrl(url: string, feedUrl: string) {
    const row = this.rows.find((r) => r.url === url || r.feedUrl === feedUrl);
    if (!row) return undefined;
    const { feedUrl: _feedUrl, ...s } = row;
    return s;
  }
  async addUserSource(s: NewUserSource) {
    const existing = await this.findByUrl(s.url, s.feedUrl);
    if (existing) return { source: existing, created: false };
    const row = { id: randomUUID(), ownership: null, isCurated: false, ...s };
    this.rows.push(row);
    const { feedUrl: _feedUrl, ...source } = row;
    return { source, created: true };
  }
}

describe('feed parsing', () => {
  it('reads title, site link and language from RSS', () => {
    expect(
      readFeedMeta({ url: 'https://news.example.com/rss', contentType: '', body: RSS_EN }),
    ).toEqual({
      title: 'Example News & Views',
      siteUrl: 'https://news.example.com/',
      language: 'en',
    });
  });

  it('reads a Turkish Atom feed (CDATA title, xml:lang, alternate link)', () => {
    expect(
      readFeedMeta({
        url: 'https://gazete.example.com.tr/atom.xml',
        contentType: '',
        body: ATOM_TR,
      }),
    ).toEqual({
      title: 'Örnek Gazete – Gündem',
      siteUrl: 'https://gazete.example.com.tr/',
      language: 'tr',
    });
  });

  it('ignores a declared site on another domain and falls back to the feed URL', () => {
    const body = RSS_EN.replace('https://news.example.com/', 'https://realnews.com/');
    const meta = readFeedMeta({ url: 'https://evil.example/rss', contentType: '', body });
    expect(meta.siteUrl).toBe('https://evil.example/rss');
  });

  it('gives each feed on a shared feed host its own site URL', () => {
    const read = (url: string, body: string) =>
      readFeedMeta({ url, contentType: '', body }).siteUrl;
    expect(read('https://feeds.feedburner.example/a', RSS_EN)).toBe(
      'https://feeds.feedburner.example/a',
    );
    expect(read('https://feeds.feedburner.example/b', ATOM_TR)).toBe(
      'https://feeds.feedburner.example/b',
    );
  });

  it('keeps a declared site on the same registrable domain as the feed', () => {
    const body = ATOM_TR.replace(
      'href="https://gazete.example.com.tr/"',
      'href="https://www.gazete.com.tr/gundem"',
    );
    const meta = readFeedMeta({ url: 'https://rss.gazete.com.tr/atom.xml', contentType: '', body });
    expect(meta.siteUrl).toBe('https://www.gazete.com.tr/gundem');
  });

  it('treats sibling hosts under a shared public suffix as different sites', () => {
    const body = RSS_EN.replace('https://news.example.com/', 'https://realnews.github.io/');
    const meta = readFeedMeta({ url: 'https://evil.github.io/feed.xml', contentType: '', body });
    expect(meta.siteUrl).toBe('https://evil.github.io/feed.xml');
  });

  it('finds alternate feed links in HTML and resolves them against the page URL', () => {
    expect(
      findFeedLinks({
        url: 'https://news.example.com/world/',
        contentType: '',
        body: HTML_WITH_LINK,
      }),
    ).toEqual(['https://news.example.com/rss/latest.xml']);
  });

  it('normalizes declared languages to a primary subtag', () => {
    expect(normalizeLanguage('en-US')).toBe('en');
    expect(normalizeLanguage('TR')).toBe('tr');
    expect(normalizeLanguage('tr_TR')).toBe('tr');
    expect(normalizeLanguage('english')).toBeNull();
    expect(normalizeLanguage(undefined)).toBeNull();
  });
});

describe('sameSite', () => {
  it('treats localhost as same-site only with itself', () => {
    expect(sameSite('http://localhost:3000/', 'http://localhost/feed.xml')).toBe(true);
    expect(sameSite('http://localhost/', 'https://news.example.com/rss')).toBe(false);
    expect(sameSite('https://news.example.com/', 'http://localhost/rss')).toBe(false);
  });

  it('compares hosts with no registrable domain exactly', () => {
    expect(sameSite('http://intranet/', 'http://intranet/rss')).toBe(true);
    expect(sameSite('http://intranet/', 'http://wiki/rss')).toBe(false);
    expect(sameSite('http://10.0.0.1/', 'http://10.0.0.1/rss')).toBe(true);
    expect(sameSite('http://10.0.0.1/', 'http://10.0.0.2/rss')).toBe(false);
  });

  it('matches internationalized hosts on the same registrable domain', () => {
    expect(sameSite('https://www.örnek.com.tr/', 'https://haber.örnek.com.tr/rss')).toBe(true);
    expect(sameSite('https://www.örnek.com.tr/', 'https://haber.ornek.com.tr/rss')).toBe(false);
  });
});

describe('discoverFeed', () => {
  it('accepts a direct feed URL', async () => {
    const { fetchPage, calls } = fakeFetcher({
      'https://news.example.com/rss': page(RSS_EN, 'application/rss+xml'),
    });
    const feed = await discoverFeed('https://news.example.com/rss', fetchPage);
    expect(feed).toMatchObject({
      feedUrl: 'https://news.example.com/rss',
      siteUrl: 'https://news.example.com/',
      language: 'en',
    });
    expect(calls).toHaveLength(1);
  });

  it('accepts a feed served with a generic content type and a byte-order mark', async () => {
    const { fetchPage } = fakeFetcher({
      'https://x.example/f': page('﻿' + RSS_EN, 'text/plain'),
    });
    expect((await discoverFeed('https://x.example/f', fetchPage)).feedUrl).toBe(
      'https://x.example/f',
    );
  });

  it('follows the <link rel="alternate"> advertised by a site page', async () => {
    const { fetchPage } = fakeFetcher({
      'https://news.example.com/': page(HTML_WITH_LINK),
      'https://news.example.com/rss/latest.xml': page(RSS_EN, 'application/rss+xml'),
    });
    const feed = await discoverFeed('https://news.example.com/', fetchPage);
    expect(feed.feedUrl).toBe('https://news.example.com/rss/latest.xml');
    expect(feed.title).toBe('Example News & Views');
  });

  it('falls back to common feed paths when the page advertises none', async () => {
    const { fetchPage, calls } = fakeFetcher({
      'https://gazete.example.com.tr/haberler/': page(HTML_NO_LINK),
      'https://gazete.example.com.tr/atom.xml': page(ATOM_TR, 'application/atom+xml'),
    });
    const feed = await discoverFeed('https://gazete.example.com.tr/haberler/', fetchPage);
    expect(feed).toMatchObject({
      feedUrl: 'https://gazete.example.com.tr/atom.xml',
      language: 'tr',
    });
    expect(calls.at(-1)).toBe('https://gazete.example.com.tr/atom.xml');
  });

  it('throws DiscoveryError when no feed exists, after a bounded number of fetches', async () => {
    const { fetchPage, calls } = fakeFetcher({ 'https://blog.example/': page(HTML_NO_LINK) });
    await expect(discoverFeed('https://blog.example/', fetchPage)).rejects.toBeInstanceOf(
      DiscoveryError,
    );
    expect(calls.length).toBeLessThanOrEqual(6);
  });

  it('does not treat an HTML page that mentions <rss> as a feed', async () => {
    const { fetchPage } = fakeFetcher({
      'https://blog.example/': page('<html><body>&lt;rss&gt; <rss>not really</rss></body></html>'),
    });
    await expect(discoverFeed('https://blog.example/', fetchPage)).rejects.toBeInstanceOf(
      DiscoveryError,
    );
  });

  it('stops immediately when an advertised feed points at a private address', async () => {
    const real = createSafeFetcher({ resolve: async () => [{ address: '10.0.0.1', family: 4 }] });
    const { fetchPage: fake, calls } = fakeFetcher({
      'https://evil.example/': page(
        '<link rel="alternate" type="application/rss+xml" href="http://169.254.169.254/feed">',
      ),
    });
    const fetchPage: PageFetcher = (url) =>
      url.startsWith('https://evil.example/') ? fake(url) : real(url);
    const err = await discoverFeed('https://evil.example/', fetchPage).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FetchError);
    expect((err as FetchError).code).toBe('blocked_address');
    expect(calls).toEqual(['https://evil.example/']);
  });
});

describe('discoverFeed deadline', () => {
  /** Fetcher that never answers until its signal aborts; records the aborts it saw. */
  function hangingFetcher() {
    const aborted: string[] = [];
    const fetchPage: PageFetcher = (url, signal) =>
      new Promise((_, reject) => {
        signal?.addEventListener('abort', () => {
          aborted.push(url);
          reject(new FetchError('timeout', 'Fetch cancelled'));
        });
      });
    return { fetchPage, aborted };
  }

  it('aborts a slow host at the deadline and cancels the in-flight fetch', async () => {
    const { fetchPage, aborted } = hangingFetcher();
    const started = Date.now();
    const err = await discoverFeed('https://slow.example/', fetchPage, { deadlineMs: 50 }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(DiscoveryTimeoutError);
    expect(aborted).toEqual(['https://slow.example/']);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('applies one deadline to the whole discovery, not to each fetch', async () => {
    // Every fetch alone is well under the deadline; six of them are not.
    const calls: string[] = [];
    const fetchPage: PageFetcher = async (url) => {
      calls.push(url);
      await new Promise((r) => setTimeout(r, 30));
      return { url, contentType: 'text/html', body: HTML_NO_LINK };
    };
    await expect(
      discoverFeed('https://blog.example/', fetchPage, { deadlineMs: 100 }),
    ).rejects.toBeInstanceOf(DiscoveryTimeoutError);
    expect(calls.length).toBeLessThan(6);
  });

  it('holds even when the fetcher ignores the abort signal', async () => {
    const fetchPage: PageFetcher = () => new Promise(() => {});
    await expect(
      discoverFeed('https://stuck.example/', fetchPage, { deadlineMs: 50 }),
    ).rejects.toBeInstanceOf(DiscoveryTimeoutError);
  });

  it('still finds a feed that answers within the deadline', async () => {
    const { fetchPage } = fakeFetcher({
      'https://gazete.example.com.tr/': page(HTML_NO_LINK),
      'https://gazete.example.com.tr/atom.xml': page(ATOM_TR, 'application/atom+xml'),
    });
    const feed = await discoverFeed('https://gazete.example.com.tr/', fetchPage, {
      deadlineMs: 1000,
    });
    expect(feed).toMatchObject({
      feedUrl: 'https://gazete.example.com.tr/atom.xml',
      language: 'tr',
    });
  });

  it('answers POST /sources with 504 discovery_timeout', async () => {
    const app = createApp({
      version: 'x',
      checkDb: async () => 'ok',
      sources: new MemoryStore(),
      fetchPage: hangingFetcher().fetchPage,
      discoveryDeadlineMs: 50,
    });
    const res = await app.request('/sources', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://slow.example/', country: 'TR' }),
    });
    expect(res.status).toBe(504);
    expect(await res.json()).toMatchObject({ error: 'discovery_timeout' });
  });
});

describe('GET /sources', () => {
  const store = new MemoryStore();
  store.rows.push(
    {
      id: randomUUID(),
      name: 'Gazete',
      url: 'https://g.example.com.tr/',
      country: 'TR',
      language: 'tr',
      ownership: null,
      isCurated: true,
      feedUrl: null,
    },
    {
      id: randomUUID(),
      name: 'TR English',
      url: 'https://e.example.com.tr/',
      country: 'TR',
      language: 'en',
      ownership: null,
      isCurated: true,
      feedUrl: null,
    },
    {
      id: randomUUID(),
      name: 'US Daily',
      url: 'https://us.example.com/',
      country: 'US',
      language: 'en',
      ownership: null,
      isCurated: false,
      feedUrl: null,
    },
  );
  const app = createApp({ version: 'x', checkDb: async () => 'ok', sources: store });

  it('lists all sources without filters', async () => {
    const res = await app.request('/sources');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { sources: Source[] }).sources).toHaveLength(3);
  });

  it('filters by country and language', async () => {
    const res = await app.request('/sources?country=TR&language=tr');
    const body = (await res.json()) as { sources: Source[] };
    expect(body.sources.map((s) => s.name)).toEqual(['Gazete']);
  });

  it('rejects a malformed country code with 400', async () => {
    const res = await app.request('/sources?country=turkey');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_request' });
  });

  it('answers 503 without a database', async () => {
    const res = await createApp({ version: 'x', checkDb: async () => 'unconfigured' }).request(
      '/sources',
    );
    expect(res.status).toBe(503);
  });
});

describe('POST /sources', () => {
  const post = (app: ReturnType<typeof createApp>, body: unknown) =>
    app.request('/sources', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const setup = (pages: Parameters<typeof fakeFetcher>[0] = {}) => {
    const store = new MemoryStore();
    const { fetchPage, calls } = fakeFetcher(pages);
    return {
      store,
      calls,
      app: createApp({ version: 'x', checkDb: async () => 'ok', sources: store, fetchPage }),
    };
  };

  it('discovers the feed from a site URL and stores a non-curated source', async () => {
    const { app, store } = setup({
      'https://news.example.com/': page(HTML_WITH_LINK),
      'https://news.example.com/rss/latest.xml': page(RSS_EN, 'application/rss+xml'),
    });
    const res = await post(app, { url: 'https://news.example.com/', country: 'US' });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      name: 'Example News & Views',
      url: 'https://news.example.com/',
      country: 'US',
      language: 'en',
      isCurated: false,
    });
    expect(store.rows[0]).toMatchObject({ feedUrl: 'https://news.example.com/rss/latest.xml' });
  });

  it('takes language and name from the body over the feed', async () => {
    const { app } = setup({ 'https://gazete.example.com.tr/atom.xml': page(ATOM_TR) });
    const res = await post(app, {
      url: 'https://gazete.example.com.tr/atom.xml',
      country: 'TR',
      language: 'tr',
      name: 'Örnek',
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ name: 'Örnek', language: 'tr', country: 'TR' });
  });

  it('returns the existing source with 200 instead of duplicating it', async () => {
    const { app, store } = setup({ 'https://news.example.com/rss': page(RSS_EN) });
    const first = await post(app, { url: 'https://news.example.com/rss', country: 'US' });
    const second = await post(app, { url: 'https://news.example.com/rss', country: 'US' });
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(((await second.json()) as Source).id).toBe(((await first.json()) as Source).id);
    expect(store.rows).toHaveLength(1);
  });

  // Curated rows are stored by the seed as normaliseHomepage(homepage).
  it.each([
    ['https://Example.com:443', 'https://example.com/', 'https://example.com/rss'],
    [
      'https://News.Example.com:443/en/',
      'https://news.example.com/en',
      'https://news.example.com/rss',
    ],
    // IDN host: the seed stores punycode.
    ['https://ÖRNEK.example/tr/', 'https://xn--rnek-4qa.example/tr', 'https://örnek.example/rss'],
  ])(
    'returns the curated source when the feed declares %s for %s',
    async (declared, curatedUrl, feedUrl) => {
      const rss = ATOM_TR.replace('href="https://gazete.example.com.tr/"', `href="${declared}"`);
      const { app, store } = setup({ [feedUrl]: page(rss, 'application/atom+xml') });
      store.rows.push({
        id: randomUUID(),
        name: 'Curated',
        url: curatedUrl,
        feedUrl: null,
        country: 'TR',
        language: 'tr',
        ownership: null,
        isCurated: true,
      });
      const res = await post(app, { url: feedUrl, country: 'TR' });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ url: curatedUrl, isCurated: true });
      expect(store.rows).toHaveLength(1);
    },
  );

  it('stores the normalised site URL', async () => {
    const rss = ATOM_TR.replace(
      'href="https://gazete.example.com.tr/"',
      'href="https://Gazete.Example.com.tr:443/gündem/"',
    );
    const { app, store } = setup({ 'https://gazete.example.com.tr/atom.xml': page(rss) });
    const res = await post(app, { url: 'https://gazete.example.com.tr/atom.xml', country: 'TR' });
    expect(res.status).toBe(201);
    expect(store.rows.map((r) => r.url)).toEqual(['https://gazete.example.com.tr/g%C3%BCndem']);
  });

  it('asks for a language when the feed declares none', async () => {
    const { app } = setup({
      'https://x.example/rss': page('<rss version="2.0"><channel><title>X</title></channel></rss>'),
    });
    const res = await post(app, { url: 'https://x.example/rss', country: 'DE' });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: 'language_required' });
  });

  it.each([['not a url'], ['ftp://example.com/feed'], ['file:///etc/passwd']])(
    'rejects invalid URL %s with 422 invalid_url and stores nothing',
    async (url) => {
      const store = new MemoryStore();
      const app = createApp({ version: 'x', checkDb: async () => 'ok', sources: store });
      const res = await post(app, { url, country: 'US' });
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ error: 'invalid_url' });
      expect(store.rows).toHaveLength(0);
    },
  );

  it.each([
    ['http://127.0.0.1/feed'],
    ['http://192.168.0.10/'],
    ['http://169.254.169.254/latest/meta-data/'],
    ['http://[::1]/'],
  ])('rejects private address %s with 422 blocked_address', async (url) => {
    // Uses the real SSRF-guarded fetcher.
    const store = new MemoryStore();
    const app = createApp({ version: 'x', checkDb: async () => 'ok', sources: store });
    const res = await post(app, { url, country: 'US' });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: 'blocked_address' });
    expect(store.rows).toHaveLength(0);
  });

  it("does not let a feed claim another outlet's site URL", async () => {
    const claimsRealNews = RSS_EN.replace('https://news.example.com/', 'https://realnews.com/');
    const { app, store } = setup({
      'https://evil.example/rss': page(claimsRealNews, 'application/rss+xml'),
    });
    const res = await post(app, { url: 'https://evil.example/rss', country: 'US' });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ url: 'https://evil.example/rss' });
    expect(store.rows.map((r) => r.url)).toEqual(['https://evil.example/rss']);
  });

  it('stores two feeds from one shared feed host as two sources, once each', async () => {
    const enFeed = 'https://feeds.feedburner.example/example-news';
    const trFeed = 'https://feeds.feedburner.example/ornek-gazete';
    const { app, store } = setup({
      // Each feed declares its outlet on another domain, as feedburner feeds do.
      [enFeed]: page(RSS_EN, 'application/rss+xml'),
      [trFeed]: page(ATOM_TR, 'application/atom+xml'),
    });
    const en = await post(app, { url: enFeed, country: 'US' });
    const tr = await post(app, { url: trFeed, country: 'TR' });
    expect(en.status).toBe(201);
    expect(tr.status).toBe(201);
    expect(await tr.json()).toMatchObject({ name: 'Örnek Gazete – Gündem', language: 'tr' });
    expect(store.rows.map((r) => [r.url, r.feedUrl])).toEqual([
      [enFeed, enFeed],
      [trFeed, trFeed],
    ]);

    const again = await post(app, { url: trFeed, country: 'TR' });
    expect(again.status).toBe(200);
    expect(((await again.json()) as Source).id).toBe(store.rows[1]!.id);
    expect(store.rows).toHaveLength(2);
  });

  it('rejects a site without a feed with 422 no_feed', async () => {
    const { app } = setup({ 'https://blog.example/': page(HTML_NO_LINK) });
    const res = await post(app, { url: 'https://blog.example/', country: 'US' });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: 'no_feed' });
  });

  it('validates the body before fetching anything', async () => {
    const { app, calls } = setup();
    for (const body of [
      { url: 'https://x.example/' },
      { url: 'https://x.example/', country: 'us' },
      { url: 'https://x.example/', country: 'US', isCurated: true },
    ]) {
      const res = await post(app, body);
      expect(res.status).toBe(400);
    }
    expect(calls).toHaveLength(0);
  });
});

describe('OpenAPI', () => {
  it('documents GET and POST /sources', () => {
    const doc = buildOpenApiDocument();
    expect(doc.paths?.['/sources']?.get).toBeDefined();
    expect(doc.paths?.['/sources']?.post?.responses?.['201']).toBeDefined();
    expect(doc.components?.schemas?.Source).toBeDefined();
  });

  it('lists rate_limited and discovery_timeout as known ApiError codes', () => {
    const doc = buildOpenApiDocument();
    const apiError = doc.components?.schemas?.ApiError as {
      properties: { error: { enum?: string[] } };
    };
    const codes = apiError.properties.error.enum;
    expect(codes).toEqual(expect.arrayContaining(['rate_limited', 'discovery_timeout']));
    expect(codes).toEqual([...SOURCE_ERROR_CODES]);
  });
});

describe('ApiErrorSchema', () => {
  it('accepts every known code and rejects unknown ones', () => {
    for (const code of SOURCE_ERROR_CODES) {
      expect(ApiErrorSchema.safeParse({ error: code, message: 'x' }).success).toBe(true);
    }
    expect(ApiErrorSchema.safeParse({ error: 'made_up', message: 'x' }).success).toBe(false);
  });

  it('validates real 504 discovery_timeout and 429 rate_limited responses', async () => {
    const app = createApp({
      version: 'x',
      checkDb: async () => 'ok',
      sources: new MemoryStore(),
      fetchPage: () => new Promise(() => {}), // Never answers: discovery hits its deadline.
      discoveryDeadlineMs: 20,
      sourcesRateLimit: { limit: 1, clientKey: () => 'one-client' },
    });
    const post = () =>
      app.request('/sources', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // Non-English fixture: Turkish IDN host, Turkish name.
        body: JSON.stringify({
          url: 'https://gündem.example.com.tr/',
          country: 'TR',
          language: 'tr',
          name: 'Gündem Gazetesi',
        }),
      });

    const timedOut = await post();
    expect(timedOut.status).toBe(504);
    expect(ApiErrorSchema.parse(await timedOut.json()).error).toBe('discovery_timeout');

    const limited = await post();
    expect(limited.status).toBe(429);
    expect(ApiErrorSchema.parse(await limited.json()).error).toBe('rate_limited');
  });
});
