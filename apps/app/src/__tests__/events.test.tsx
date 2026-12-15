import type { EventDetail, EventPage, FeedAxisScore, FeedItem, Source } from '@unbiased/shared';
import { act, fireEvent, renderRouter, screen, waitFor, within } from 'expo-router/testing-library';

import { DEMO_AXES } from '@/api/demo';
import TabsLayout from '@/app/(tabs)/_layout';
import EventsScreen from '@/app/(tabs)/events';
import RootLayout from '@/app/_layout';
import EventScreen from '@/app/event/[id]';
import { updateAxisPrefs } from '@/axes/useAxisPrefs';
import { blindspotsOn, eventCoverage, eventScope, placementsOn } from '@/events/compare';
import { resources, setLocale } from '@/i18n';
import { serializePrefs } from '@/sources/prefs';
import { writeStored } from '@/sources/storage';
import { makeArticle } from '@/test-utils/mockFeed';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US' }],
}));

const en = resources.en.events;
const tr = resources.tr.events;
const EVENT_ID = '3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c';
const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/events': EventsScreen,
  'event/[id]': EventScreen,
};

const score = (
  axis: FeedAxisScore['axis'],
  value: number | null,
  calibrated = true,
): FeedAxisScore => ({
  axis,
  score: value,
  confidence: value === null ? null : 0.8,
  low: null,
  high: null,
  scorerVersion: value === null ? null : 'blend@1.0.0+abc',
  calibrated: value === null ? null : calibrated,
});

const outlet = (n: number, name: string, overrides: Partial<FeedItem>, value: number | null) =>
  makeArticle(n, {
    source: { id: `00000000-0000-4000-9000-00000000000${n}`, name, url: 'https://example.com' },
    scores: [score('economic', null), score('social', null), score('government_alignment', value)],
    ...overrides,
  });

// One Turkish event covered in Turkish and German; nobody from the opposition side.
const ARTICLES: FeedItem[] = [
  outlet(1, 'Hürriyet Örnek', { language: 'tr', country: 'TR' }, 0.7),
  outlet(2, 'Deutsche Beispiel', { language: 'de', country: 'DE' }, 0.1),
  outlet(3, 'Yeni Örnek', { language: 'tr', country: 'TR' }, null),
];

const DETAIL: EventDetail = {
  id: EVENT_ID,
  title: 'Merkez Bankası faiz kararı',
  articleCount: 3,
  firstSeenAt: '2026-12-07T09:00:00.000Z',
  lastSeenAt: '2026-12-08T09:00:00.000Z',
  articles: ARTICLES,
  nextCursor: null,
  spread: [
    { axis: 'economic', scoredCount: 0, shares: [0, 0, 0, 0, 0], blindspot: null },
    { axis: 'social', scoredCount: 0, shares: [0, 0, 0, 0, 0], blindspot: null },
    {
      axis: 'government_alignment',
      scoredCount: 2,
      shares: [0, 0, 0.5, 0, 0.5],
      blindspot: 'negative',
    },
  ],
  blindspot: true,
};

const PAGE: EventPage = {
  items: [
    {
      id: EVENT_ID,
      title: DETAIL.title,
      articleCount: 3,
      sourceCount: 3,
      firstSeenAt: DETAIL.firstSeenAt,
      lastSeenAt: DETAIL.lastSeenAt,
    },
    {
      id: '00000000-0000-4000-b000-000000000002',
      title: null,
      articleCount: 2,
      sourceCount: 2,
      firstSeenAt: DETAIL.firstSeenAt,
      lastSeenAt: DETAIL.lastSeenAt,
    },
  ],
  nextCursor: null,
};

/**
 * A fake API for GET /sources, /axes, /events and /events/{id}; returns the URLs asked for.
 * `more` maps a cursor to the event page it answers; `failing` makes those cursors fail.
 */
function mockApi({
  detail = DETAIL as EventDetail | null,
  page = PAGE,
  more = {} as Record<string, EventDetail>,
  failing = new Set<string>(),
  sources = [] as Source[],
} = {}) {
  const respond = (body: unknown, status = 200) =>
    ({ ok: status < 400, status, json: async () => body }) as Response;
  const urls: string[] = [];
  global.fetch = (async (url: string) => {
    urls.push(url);
    const { pathname: path, searchParams } = new URL(url, 'http://test.invalid');
    if (path.endsWith('/sources')) return respond({ sources });
    if (path.endsWith('/axes')) return respond({ axes: DEMO_AXES });
    if (path.endsWith('/events')) return respond(page);
    const cursor = searchParams.get('cursor');
    if (detail && path.endsWith(`/events/${detail.id}`)) {
      if (cursor === null) return respond(detail);
      if (failing.has(cursor)) return respond({ error: 'internal', message: 'Boom' }, 500);
      if (more[cursor]) return respond(more[cursor]);
    }
    return respond({ error: 'not_found', message: 'Not found' }, 404);
  }) as unknown as typeof fetch;
  return urls;
}

afterEach(async () => {
  await act(() => setLocale('en'));
});

describe('event compare logic', () => {
  it('places scored articles from the negative pole up and counts the rest', () => {
    const { placed, unscored } = placementsOn(ARTICLES, 'government_alignment');
    expect(placed.map((p) => [p.sourceName, p.country, p.language, p.value])).toEqual([
      ['Deutsche Beispiel', 'DE', 'de', 0.1],
      ['Hürriyet Örnek', 'TR', 'tr', 0.7],
    ]);
    expect(unscored).toBe(1);
    expect(placementsOn(ARTICLES, 'economic')).toEqual({ placed: [], unscored: 3 });
  });

  it('lists the distinct countries and languages of the coverage', () => {
    expect(eventCoverage(ARTICLES)).toEqual({ countries: ['DE', 'TR'], languages: ['de', 'tr'] });
  });

  it('keeps blindspots only on the axes the reader picked', () => {
    expect(blindspotsOn(DETAIL.spread, ['government_alignment']).map((s) => s.axis)).toEqual([
      'government_alignment',
    ]);
    expect(blindspotsOn(DETAIL.spread, ['economic', 'social'])).toEqual([]);
  });

  it("scopes the event list to the countries and languages of the reader's sources", () => {
    const source = (id: string, country: string, language: string): Source => ({
      id,
      name: id,
      url: 'https://example.com',
      country,
      language,
      ownership: null,
      isCurated: true,
    });
    const sources = [source('a', 'TR', 'tr'), source('b', 'DE', 'de'), source('c', 'TR', 'en')];
    expect(eventScope(sources, ['a', 'c'])).toEqual({ countries: ['TR'], languages: ['en', 'tr'] });
    expect(eventScope(sources, undefined)).toEqual({});
    expect(eventScope(sources, ['unknown'])).toEqual({});
  });
});

describe('Events tab', () => {
  it('lists events, names untitled ones and opens the compare screen', async () => {
    mockApi();
    const view = await renderRouter(routes, { initialUrl: '/events' });

    expect(await screen.findByText(DETAIL.title!)).toBeTruthy();
    expect(screen.getByText(en.untitled)).toBeTruthy();

    await fireEvent.press(screen.getByText(DETAIL.title!));
    expect(await screen.findByTestId('blindspot-badge')).toBeTruthy();
    expect(view).toHavePathname(`/event/${EVENT_ID}`);
  });

  it('says so when there are no events', async () => {
    mockApi({ page: { items: [], nextCursor: null } });
    await renderRouter(routes, { initialUrl: '/events' });
    expect(await screen.findByText(en.empty)).toBeTruthy();
  });
});

describe('event compare screen', () => {
  it('places each outlet on the axis, marks country and language and shows the blindspot', async () => {
    mockApi();
    await renderRouter(routes, { initialUrl: `/event/${EVENT_ID}` });

    expect(await screen.findByTestId('blindspot-badge')).toBeTruthy();
    expect(screen.getByText(en.compare.blindspot)).toBeTruthy();
    expect(screen.getByTestId('event-countries')).toHaveTextContent('Countries: DE, TR');
    expect(screen.getByTestId('event-languages')).toHaveTextContent('Languages: de, tr');

    const axis = within(screen.getByTestId('compare-government_alignment'));
    expect(axis.getByTestId('blindspot-government_alignment')).toHaveTextContent(
      'Little coverage from the Opposition side',
    );
    expect(
      axis.getByLabelText(
        'Hürriyet Örnek, TR, tr: +0.70 on a scale from Opposition (-1) to Government-aligned (+1)',
      ),
    ).toBeTruthy();
    expect(axis.getByLabelText(/^Deutsche Beispiel, DE, de: \+0\.10/)).toBeTruthy();
    expect(axis.getByText('1 story is not scored on this axis yet.')).toBeTruthy();
  });

  it('hides the badge when the blindspot is on an axis the reader turned off', async () => {
    mockApi();
    await act(() => updateAxisPrefs(() => ({ hidden: ['government_alignment'] })));
    await renderRouter(routes, { initialUrl: `/event/${EVENT_ID}` });

    expect(await screen.findByTestId('compare-economic')).toBeTruthy();
    expect(screen.queryByTestId('blindspot-badge')).toBeNull();
    expect(screen.queryByTestId('compare-government_alignment')).toBeNull();
  });

  it('reads in Turkish', async () => {
    mockApi();
    await act(() => setLocale('tr'));
    await renderRouter(routes, { initialUrl: `/event/${EVENT_ID}` });

    expect(await screen.findByText(tr.compare.blindspot)).toBeTruthy();
    expect(screen.getByTestId('blindspot-government_alignment')).toHaveTextContent(
      'Muhalif taraftan az haber var',
    );
    expect(screen.getByTestId('event-languages')).toHaveTextContent('Diller: de, tr');
  });

  it("sends the reader's languages for the fallback title, without changing the articles", async () => {
    const source = (n: number, country: string, language: string): Source => ({
      id: `00000000-0000-4000-a000-00000000000${n}`,
      name: `Kaynak ${n}`,
      url: 'https://example.com',
      country,
      language,
      ownership: null,
      isCurated: true,
    });
    const urls = mockApi({
      sources: [source(1, 'TR', 'tr'), source(2, 'TR', 'en'), source(3, 'DE', 'de')],
    });
    // A Turkish reader: the predefined list is the two Turkish outlets, in Turkish and English.
    await writeStored(serializePrefs({ off: [], on: [], custom: [], region: 'TR' }));
    await renderRouter(routes, { initialUrl: `/event/${EVENT_ID}` });

    expect(await screen.findByTestId('blindspot-badge')).toBeTruthy();
    const detail = `/events/${EVENT_ID}`;
    await waitFor(() =>
      expect(urls.filter((u) => u.includes(detail)).at(-1)).toMatch(
        /\?languages=en%2Ctr&limit=50$/,
      ),
    );
    // The articles are the same as without languages.
    expect(screen.getByTestId('event-languages')).toHaveTextContent('Languages: de, tr');
    expect(screen.getByLabelText(/^Hürriyet Örnek, TR, tr/)).toBeTruthy();
  });

  it('omits languages when the reader has not narrowed their sources', async () => {
    const urls = mockApi();
    await renderRouter(routes, { initialUrl: `/event/${EVENT_ID}` });

    expect(await screen.findByTestId('blindspot-badge')).toBeTruthy();
    const detailUrls = urls.filter((u) => u.includes(`/events/${EVENT_ID}`));
    expect(detailUrls.length).toBeGreaterThan(0);
    expect(detailUrls.some((u) => u.includes('languages='))).toBe(false);
  });

  it('says the event is not available for an unknown or malformed id', async () => {
    const urls = mockApi({ detail: null });
    await renderRouter(routes, { initialUrl: `/event/${EVENT_ID}` });
    expect(await screen.findByText(en.notFound)).toBeTruthy();

    await renderRouter(routes, { initialUrl: '/event/not-a-uuid' });
    expect(await screen.findByText(en.notFound)).toBeTruthy();
    expect(urls.some((u) => u.includes('not-a-uuid'))).toBe(false);
  });

  it('offers a way back to Events when opened by link with no history', async () => {
    mockApi();
    await renderRouter(routes, { initialUrl: `/event/${EVENT_ID}` });
    await screen.findByTestId('blindspot-badge');

    await fireEvent.press(screen.getByLabelText('Back to Events'));

    expect(screen).toHavePathname('/events');
  });

  it('titles the not-available state and links to Events', async () => {
    mockApi({ detail: null });
    await renderRouter(routes, { initialUrl: `/event/${EVENT_ID}` });

    expect(await screen.findByText(en.notFound)).toBeTruthy();
    expect(screen.getAllByText(en.unavailableTitle).length).toBeGreaterThan(0);
    await fireEvent.press(screen.getByTestId('go-to-events'));

    expect(screen).toHavePathname('/events');
  });
});

describe('event compare screen paging', () => {
  const many = (from: number, count: number, overrides: Partial<FeedItem> = {}) =>
    Array.from({ length: count }, (_, i) =>
      makeArticle(from + i, {
        source: {
          id: `00000000-0000-4000-9000-${String(from + i).padStart(12, '0')}`,
          name: `Outlet ${from + i}`,
          url: 'https://example.com',
        },
        language: 'tr',
        country: 'TR',
        scores: [
          score('economic', null),
          score('social', null),
          score('government_alignment', 0.6),
        ],
        ...overrides,
      }),
    );
  // 52 articles: the first page has 50, the second the last two, one of them from the US.
  const FIRST: EventDetail = {
    ...DETAIL,
    articleCount: 52,
    articles: many(1, 50),
    nextCursor: 'c2',
  };
  const SECOND: EventDetail = {
    ...FIRST,
    articles: [...many(51, 1), ...many(52, 1, { language: 'en', country: 'US' })],
    nextCursor: null,
  };

  it('loads every page and keeps the count, spread and blindspot from the first', async () => {
    const urls = mockApi({ detail: FIRST, more: { c2: SECOND } });
    await renderRouter(routes, { initialUrl: `/event/${EVENT_ID}` });

    expect(await screen.findByTestId('blindspot-badge')).toBeTruthy();
    expect(screen.getByText('52 stories')).toBeTruthy();
    expect(screen.getByText('Showing 50 of 52 stories')).toBeTruthy();
    expect(screen.queryByLabelText(/^Outlet 52, US, en/)).toBeNull();
    expect(urls.some((u) => /\/events\/[^?]+\?limit=50$/.test(u))).toBe(true);

    await fireEvent.press(screen.getByText(en.loadMore));
    expect(await screen.findByLabelText(/^Outlet 52, US, en: \+0\.60/)).toBeTruthy();
    expect(screen.getByLabelText(/^Outlet 1, TR, tr: \+0\.60/)).toBeTruthy();
    expect(urls.some((u) => u.includes('cursor=c2'))).toBe(true);
    expect(screen.getByText('52 stories')).toBeTruthy();
    expect(screen.getByTestId('blindspot-badge')).toBeTruthy();
    expect(screen.getByTestId('blindspot-government_alignment')).toBeTruthy();
    expect(screen.getByTestId('event-countries')).toHaveTextContent('Countries: TR, US');
    // Every page is loaded, so there is nothing more to offer.
    expect(screen.queryByTestId('event-more')).toBeNull();
  });

  it('keeps the loaded articles and offers a retry when a page fails', async () => {
    const failing = new Set(['c2']);
    mockApi({ detail: FIRST, more: { c2: SECOND }, failing });
    await renderRouter(routes, { initialUrl: `/event/${EVENT_ID}` });

    await fireEvent.press(await screen.findByText(en.loadMore));
    expect(await screen.findByText(en.moreError, {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByTestId('blindspot-badge')).toBeTruthy();
    expect(screen.getByLabelText(/^Outlet 1, TR, tr/)).toBeTruthy();
    expect(screen.queryByText(en.error)).toBeNull();

    failing.clear();
    await fireEvent.press(screen.getByText(en.retry));
    expect(await screen.findByLabelText(/^Outlet 52, US, en/)).toBeTruthy();
    expect(screen.queryByText(en.moreError)).toBeNull();
  });

  it('reads the paging controls in Turkish', async () => {
    mockApi({ detail: FIRST, more: { c2: SECOND } });
    await act(() => setLocale('tr'));
    await renderRouter(routes, { initialUrl: `/event/${EVENT_ID}` });

    expect(await screen.findByText(tr.loadMore)).toBeTruthy();
    expect(screen.getByText('52 haberden 50 tanesi gösteriliyor')).toBeTruthy();
  });
});
