import { createApiClient } from '@unbiased/shared';

import { resolveDemoMode } from '@/api/client';
import { DEMO_ARTICLE_COUNT, demoArticles, demoFetch } from '@/api/demo';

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
});
