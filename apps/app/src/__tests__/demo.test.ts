import {
  AXIS_IDS,
  coverageSpread,
  createApiClient,
  EventDetailSchema,
  EventPageSchema,
  FeedPageSchema,
} from '@unbiased/shared';

import { resolveDemoMode } from '@/api/client';
import {
  DEMO_ARTICLE_COUNT,
  DEMO_EVENTS,
  DEMO_SOURCES,
  demoArticle,
  demoArticles,
  demoEvent,
  demoFetch,
} from '@/api/demo';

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

  it('filters by country, returning only stories from the chosen countries', async () => {
    const tr = await get({ filter: { countries: ['TR'] }, limit: 50 });
    expect(tr.items.length).toBe(demoArticles.filter((a) => a.country === 'TR').length);
    expect(tr.items.every((a) => a.country === 'TR')).toBe(true);
    expect(tr.items.some((a) => a.title.startsWith('Merkez Bankası'))).toBe(true);

    const eu = await get({ filter: { countries: ['DE', 'BE'] }, limit: 50 });
    expect(eu.items.length).toBeGreaterThan(0);
    expect(new Set(eu.items.map((a) => a.country))).toEqual(new Set(['DE', 'BE']));
  });

  it.each([
    ['non-numeric', 'limit=abc&cursor=xyz'],
    ['negative', 'limit=-5&cursor=-3'],
    ['empty', 'limit=&cursor='],
  ])('falls back to the default page for %s limit and cursor', async (_, query) => {
    const response = demoFetch(`https://demo.invalid/feed?${query}`);
    await jest.runAllTimersAsync();
    const page = FeedPageSchema.parse(await (await response).json());
    expect(page.items.map((a) => a.id)).toEqual(demoArticles.slice(0, 20).map((a) => a.id));
    expect(page.nextCursor).toBe('20');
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

  it('pages through every sample event, most recently seen first, one untitled', async () => {
    const seen: (string | null)[] = [];
    let cursor: string | undefined;
    do {
      const page = client.getEvents({ limit: 4, cursor });
      await jest.runAllTimersAsync();
      const { items, nextCursor } = await page;
      expect(items.length).toBeLessThanOrEqual(4);
      seen.push(...items.map((e) => e.title));
      cursor = nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(DEMO_EVENTS.map((e) => e.title));
    expect(seen).toContain(null);
    const times = DEMO_EVENTS.map((e) => Date.parse(e.lastSeenAt));
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  it('lists Turkish events for a Turkish reader, without the extra demo fields', async () => {
    const page = client.getEvents({ countries: ['TR'], languages: ['tr'], limit: 20 });
    await jest.runAllTimersAsync();
    const { items, nextCursor } = await page;
    expect(items.map((e) => e.title)).toEqual([
      'Merkez Bankası faiz kararı',
      'İstanbul metro hattı ihalesi',
      'Anadolu’da kuraklık ve sulama desteği',
      'Üniversite sınavı düzenlemesi',
    ]);
    expect(nextCursor).toBeNull();
    expect(Object.keys(items[0]!).sort()).toEqual(
      ['articleCount', 'firstSeenAt', 'id', 'lastSeenAt', 'sourceCount', 'title'].sort(),
    );
  });

  it('falls back to the first page of events for bad limit and cursor', async () => {
    const response = demoFetch('https://demo.invalid/events?limit=abc&cursor=-1');
    await jest.runAllTimersAsync();
    const page = EventPageSchema.parse(await (await response).json());
    expect(page.items.map((e) => e.id)).toEqual(DEMO_EVENTS.map((e) => e.id));
    expect(page.nextCursor).toBeNull();
  });

  it('opens every sample event, with scored members from its countries and languages', async () => {
    for (const summary of DEMO_EVENTS) {
      const response = demoFetch(`https://demo.invalid/events/${summary.id}`);
      await jest.runAllTimersAsync();
      const event = EventDetailSchema.parse(await (await response).json());
      expect(event).toMatchObject({ id: summary.id, title: summary.title });
      expect(event.articleCount).toBe(summary.articleCount);
      expect(event.articles).toHaveLength(summary.articleCount);
      for (const a of event.articles) {
        expect(summary.countries).toContain(a.country);
        expect(summary.languages).toContain(a.language);
        expect(a.scores.map((s) => s.axis)).toEqual([...AXIS_IDS]);
        expect(a.scores.every((s) => s.score !== null)).toBe(true);
      }
      expect(event.spread.map((s) => s.axis)).toEqual([...AXIS_IDS]);
      expect(event.spread.every((s) => s.scoredCount === summary.articleCount)).toBe(true);
      // The same implementation as GET /events/{id}, so the demo cannot drift from the API.
      expect(event.spread).toEqual(coverageSpread(event.articles));
      expect(event.blindspot).toBe(event.spread.some((s) => s.blindspot !== null));
    }
  });

  it('gives every sample event a lean between -1 and 1 on every axis', () => {
    for (const e of DEMO_EVENTS) {
      expect(Object.keys(e.leans).sort()).toEqual([...AXIS_IDS].sort());
      for (const axis of AXIS_IDS) {
        expect(Number.isFinite(e.leans[axis])).toBe(true);
        expect(Math.abs(e.leans[axis])).toBeLessThanOrEqual(1);
      }
    }
  });

  it('gives at least one event a blindspot, and a Turkish one through the client', async () => {
    const url = new URL('https://demo.invalid/events');
    expect(DEMO_EVENTS.some((e) => demoEvent(e.id, url)?.blindspot)).toBe(true);

    const turkish = DEMO_EVENTS.find((e) => e.languages.includes('tr'))!;
    const pending = client.getEvent(turkish.id);
    await jest.runAllTimersAsync();
    const event = await pending;
    expect(event.articles.every((a) => a.language === 'tr')).toBe(true);
    expect(event.blindspot).toBe(true);
  });

  it('pages through an event’s members by limit and cursor', async () => {
    const big = DEMO_EVENTS.find((e) => e.articleCount > 5)!;
    const first = client.getEvent(big.id, { limit: 5 });
    await jest.runAllTimersAsync();
    const page = await first;
    expect(page.articles).toHaveLength(5);
    expect(page.nextCursor).toBe('5');
    const second = client.getEvent(big.id, { limit: 5, cursor: '5' });
    await jest.runAllTimersAsync();
    const rest = await second;
    expect(rest.articles).toHaveLength(big.articleCount - 5);
    expect(rest.nextCursor).toBeNull();
    expect(rest.spread).toEqual(page.spread);
  });

  it('answers 404 for an unknown event', async () => {
    const pending = client.getEvent('00000000-0000-4000-b000-999999999999');
    const failed = expect(pending).rejects.toMatchObject({ name: 'ApiError', status: 404 });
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
