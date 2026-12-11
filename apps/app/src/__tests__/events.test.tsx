import type { EventDetail, EventPage, FeedAxisScore, FeedItem, Source } from '@unbiased/shared';
import { act, fireEvent, renderRouter, screen, within } from 'expo-router/testing-library';

import { DEMO_AXES } from '@/api/demo';
import TabsLayout from '@/app/(tabs)/_layout';
import EventsScreen from '@/app/(tabs)/events';
import RootLayout from '@/app/_layout';
import EventScreen from '@/app/event/[id]';
import { updateAxisPrefs } from '@/axes/useAxisPrefs';
import { blindspotsOn, eventCoverage, eventScope, placementsOn } from '@/events/compare';
import { resources, setLocale } from '@/i18n';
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
      firstSeenAt: DETAIL.firstSeenAt,
      lastSeenAt: DETAIL.lastSeenAt,
    },
    {
      id: '00000000-0000-4000-b000-000000000002',
      title: null,
      articleCount: 1,
      firstSeenAt: DETAIL.firstSeenAt,
      lastSeenAt: DETAIL.lastSeenAt,
    },
  ],
  nextCursor: null,
};

/** A fake API for GET /sources, /axes, /events and /events/{id}; returns the URLs asked for. */
function mockApi({ detail = DETAIL as EventDetail | null, page = PAGE } = {}) {
  const respond = (body: unknown, status = 200) =>
    ({ ok: status < 400, status, json: async () => body }) as Response;
  const urls: string[] = [];
  global.fetch = (async (url: string) => {
    urls.push(url);
    const path = new URL(url, 'http://test.invalid').pathname;
    if (path.endsWith('/sources')) return respond({ sources: [] });
    if (path.endsWith('/axes')) return respond({ axes: DEMO_AXES });
    if (path.endsWith('/events')) return respond(page);
    if (detail && path.endsWith(`/events/${detail.id}`)) return respond(detail);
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

  it('says the event is not available for an unknown or malformed id', async () => {
    const urls = mockApi({ detail: null });
    await renderRouter(routes, { initialUrl: `/event/${EVENT_ID}` });
    expect(await screen.findByText(en.notFound)).toBeTruthy();

    await renderRouter(routes, { initialUrl: '/event/not-a-uuid' });
    expect(await screen.findByText(en.notFound)).toBeTruthy();
    expect(urls.some((u) => u.includes('not-a-uuid'))).toBe(false);
  });
});
