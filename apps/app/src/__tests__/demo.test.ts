import { createApiClient } from '@unbiased/shared';

import { resolveDemoMode } from '@/api/client';
import { DEMO_ARTICLE_COUNT, DEMO_SOURCES, demoArticle, demoArticles, demoFetch } from '@/api/demo';

describe('demo mode', () => {
  it('turns on for published phone builds without an API URL', () => {
    expect(resolveDemoMode({ apiUrl: undefined, demoFlag: undefined, os: 'ios', dev: false })).toBe(
      true,
    );
    expect(resolveDemoMode({ apiUrl: '', demoFlag: undefined, os: 'android', dev: false })).toBe(
      true,
    );
  });

  it('stays off with an API URL, on web, and in dev builds unless asked for', () => {
    expect(
      resolveDemoMode({ apiUrl: 'https://x.org/api', demoFlag: undefined, os: 'ios', dev: false }),
    ).toBe(false);
    expect(resolveDemoMode({ apiUrl: undefined, demoFlag: undefined, os: 'web', dev: false })).toBe(
      false,
    );
    expect(resolveDemoMode({ apiUrl: undefined, demoFlag: undefined, os: 'ios', dev: true })).toBe(
      false,
    );
    expect(
      resolveDemoMode({ apiUrl: 'https://x.org/api', demoFlag: '1', os: 'web', dev: true }),
    ).toBe(true);
  });
});

describe('demo feed', () => {
  beforeAll(() => jest.useFakeTimers());
  afterAll(() => jest.useRealTimers());
  const client = createApiClient({ baseUrl: 'https://demo.invalid', fetch: demoFetch });
  const get = async (request: Parameters<typeof client.getFeed>[0]) => {
    const page = client.getFeed(request);
    await jest.runAllTimersAsync();
    return page;
  };

  it('pages through every sample article, newest first', async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await get({ limit: 20, cursor });
      seen.push(...page.items.map((a) => a.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toHaveLength(DEMO_ARTICLE_COUNT);
    const times = demoArticles.map((a) => Date.parse(a.publishedAt));
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  it('filters by language, with Turkish samples included', async () => {
    const page = await get({ filter: { languages: ['tr'] }, limit: 50 });
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.every((a) => a.language === 'tr' && a.country === 'TR')).toBe(true);
  });

  it('serves every listed story by id, with its source name', async () => {
    const turkish = demoArticles.find((a) => a.language === 'tr')!;
    const story = client.getArticle(turkish.id);
    await jest.runAllTimersAsync();
    const article = await story;
    expect(article).toMatchObject({ ...turkish, source: { id: turkish.sourceId } });
    expect(article.source.name.length).toBeGreaterThan(0);
    for (const a of demoArticles) expect(demoArticle(a.id)?.source.name).toBeTruthy();
  });

  it('filters by source, and every sample comes from a source in its own country', async () => {
    const turkish = DEMO_SOURCES.find((s) => s.language === 'tr')!;
    const page = await get({ filter: { sourceIds: [turkish.id] }, limit: 50 });
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.every((a) => a.sourceId === turkish.id)).toBe(true);
    for (const a of demoArticles) {
      const s = DEMO_SOURCES.find((x) => x.id === a.sourceId)!;
      expect([s.country, s.language]).toEqual([a.country, a.language]);
    }
  });

  it('lists sample sources across countries, curated first, filtered by country', async () => {
    const all = client.getSources();
    await jest.runAllTimersAsync();
    const sources = await all;
    expect(new Set(sources.map((s) => s.country))).toEqual(new Set(['US', 'TR', 'BE', 'DE']));
    expect(sources.at(-1)?.isCurated).toBe(false);

    const tr = client.getSources({ country: 'TR' });
    await jest.runAllTimersAsync();
    expect((await tr).map((s) => s.name)).toEqual(['Örnek Gazete', 'Örnek Haber']);
  });

  it('adds a source by URL, and the same site again gives the same source', async () => {
    const first = client.addSource({
      url: 'https://haber.example.com.tr/rss',
      country: 'TR',
      language: 'tr',
    });
    await jest.runAllTimersAsync();
    const source = await first;
    expect(source).toMatchObject({
      name: 'haber.example.com.tr',
      url: 'https://haber.example.com.tr/',
      country: 'TR',
      language: 'tr',
      isCurated: false,
    });

    const again = client.addSource({ url: 'https://haber.example.com.tr/', country: 'TR' });
    await jest.runAllTimersAsync();
    expect((await again).id).toBe(source.id);
  });

  it('rejects a URL that is not http(s)', async () => {
    const bad = client.addSource({ url: 'ftp://example.com', country: 'US' });
    const failed = expect(bad).rejects.toMatchObject({ status: 422, code: 'invalid_url' });
    await jest.runAllTimersAsync();
    await failed;
  });

  it('answers 404 for an unknown id', async () => {
    const story = client.getArticle('00000000-0000-4000-8000-999999999999');
    const failed = expect(story).rejects.toMatchObject({ name: 'ApiError', status: 404 });
    await jest.runAllTimersAsync();
    await failed;
  });
});
