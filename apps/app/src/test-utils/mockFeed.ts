import type { Article, FeedPage } from '@unbiased/shared';

/**
 * Replaces global fetch: each feed call answers with the next page (the last one repeats).
 * GET /sources answers with no sources (so the feed filters nothing) and is not recorded.
 */
export function mockFeedPages(...pages: (FeedPage | Error)[]) {
  let call = 0;
  const fetchMock = jest.fn(async (_url: string) => {
    const page = pages[Math.min(call++, pages.length - 1)];
    if (page instanceof Error) throw page;
    return { ok: true, status: 200, json: async () => page } as Response;
  });
  global.fetch = (async (url: string) =>
    new URL(url, 'http://test.invalid').pathname.endsWith('/sources')
      ? ({ ok: true, status: 200, json: async () => ({ sources: [] }) } as Response)
      : fetchMock(url)) as unknown as typeof fetch;
  return fetchMock;
}

export function makeArticle(n: number, overrides: Partial<Article> = {}): Article {
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    sourceId: '0b6f0d6e-1c1a-4a57-9a4e-6f4f0f0d2a10',
    url: `https://example.com/story/${n}`,
    title: `Story ${n}`,
    summary: null,
    language: 'en',
    country: 'US',
    publishedAt: '2026-12-07T09:00:00.000Z',
    ...overrides,
  };
}
