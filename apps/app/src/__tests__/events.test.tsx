import type { EventDetail, EventPage, FeedAxisScore, FeedItem, Source } from '@unbiased/shared';
import { router } from 'expo-router';
import { render } from '@testing-library/react-native';
import { act, fireEvent, renderRouter, screen, waitFor, within } from 'expo-router/testing-library';
import { StyleSheet } from 'react-native';

import { DEMO_AXES } from '@/api/demo';
import TabsLayout from '@/app/(tabs)/_layout';
import EventsScreen from '@/app/(tabs)/events';
import RootLayout from '@/app/_layout';
import EventScreen from '@/app/event/[id]';
import { updateAxisPrefs } from '@/axes/useAxisPrefs';
import { EventAxisCompare } from '@/components/EventCompare';
import {
  blindspotsOn,
  eventCoverage,
  eventScope,
  layoutDots,
  outletColorIndex,
  placementsOn,
} from '@/events/compare';
import { themes } from '@/theme/tokens';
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

  it('stacks dots that would overlap so each outlet keeps a visible dot', () => {
    const size = 12;
    // Close and equal scores on a phone-width track, in no particular order.
    const values = [0.05, -0.05, 0.05, -1, 0.9, 0.05, 1, -0.98];
    const slots = layoutDots(values, 300, size);
    expect(slots).toHaveLength(values.length);
    for (let a = 0; a < slots.length; a += 1) {
      for (let b = a + 1; b < slots.length; b += 1) {
        const [p, q] = [slots[a]!, slots[b]!];
        // Lanes sit a dot apart, so only dots in one lane can overlap, and those never do
        // (the issue allows up to half a dot).
        if (p.lane === q.lane) expect(Math.abs(p.x - q.x)).toBeGreaterThanOrEqual(size);
      }
    }
    // Every dot stays at its score's position; only the lane changes.
    expect(slots.map((s) => Math.round(s.x * 10) / 10)).toEqual([
      157.5, 142.5, 157.5, 0, 285, 157.5, 300, 3,
    ]);
    // -0.05 and +0.05 are 15px apart, more than a dot, so they share the track.
    expect(slots[0]!.lane).toBe(0);
    expect(slots[1]!.lane).toBe(0);
    // The two other +0.05 dots stack below it.
    expect([slots[2]!.lane, slots[5]!.lane]).toEqual([1, 2]);
    expect(slots[7]!.lane).toBe(1);
    // A narrow track stacks the close pair instead.
    expect(layoutDots([-0.05, 0.05], 100, size).map((s) => s.lane)).toEqual([0, 1]);
  });

  it('gives each outlet one colour, in the order its first article comes', () => {
    const src = (id: string) => ({ source: { id, name: id, url: 'https://example.com' } });
    const first = [src('a'), src('b'), src('a'), src('c')];
    const index = outletColorIndex(first, 8);
    expect([...index]).toEqual([
      ['a', 0],
      ['b', 1],
      ['c', 2],
    ]);
    // A next page only adds outlets: the ones already shown keep their colour.
    const more = outletColorIndex([...first, src('d'), src('b')], 8);
    expect(more.get('a')).toBe(0);
    expect(more.get('b')).toBe(1);
    expect(more.get('d')).toBe(3);
    // Past the palette, colours repeat.
    expect(outletColorIndex(['a', 'b', 'c'].map(src), 2).get('c')).toBe(0);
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

  it('says how many articles come from outlets outside the plan', async () => {
    mockApi({ detail: { ...DETAIL, articles: ARTICLES.slice(0, 1), lockedArticleCount: 2 } });
    await renderRouter(routes, { initialUrl: `/event/${EVENT_ID}` });
    expect(await screen.findByText(/^2 more articles are from outlets in Gold/)).toBeTruthy();
  });

  it('draws one dot per outlet and stacks outlets with the same score', async () => {
    const same = outlet(3, 'Yeni Örnek', { language: 'tr', country: 'TR' }, 0.1);
    mockApi({ detail: { ...DETAIL, articles: [ARTICLES[0]!, ARTICLES[1]!, same] } });
    await renderRouter(routes, { initialUrl: `/event/${EVENT_ID}` });

    // The track is a picture of the rows, hidden from screen readers.
    const hidden = { includeHiddenElements: true };
    const track = await screen.findByTestId('track-government_alignment', hidden);
    await fireEvent(track, 'layout', { nativeEvent: { layout: { width: 300, height: 8 } } });
    const top = (id: string) =>
      StyleSheet.flatten(screen.getByTestId(`dot-${id}`, hidden).props.style).top as number;
    const [a, b, c] = [ARTICLES[0]!.id, ARTICLES[1]!.id, same.id];
    expect(screen.getAllByTestId(/^dot-/, hidden)).toHaveLength(3);
    // The two +0.10 outlets share a position, so one sits a lane below the other.
    expect(Math.abs(top(b) - top(c))).toBeGreaterThanOrEqual(12);
    expect(top(a)).toBe(Math.min(top(b), top(c)));
  });

  it('links each outlet to its dots with one colour on every axis and highlights the pair', async () => {
    // Both outlets scored on two axes; the second only has an uncalibrated score.
    const both = (n: number, name: string, a: number, b: number, calibrated = true) =>
      makeArticle(n, {
        source: { id: `00000000-0000-4000-9000-00000000000${n}`, name, url: 'https://x.test' },
        language: 'tr',
        country: 'TR',
        scores: [
          score('economic', a, calibrated),
          score('social', null),
          score('government_alignment', b, calibrated),
        ],
      });
    const [a, b] = [both(1, 'Hürriyet Örnek', 0.4, 0.7), both(2, 'Sözcü Örnek', -0.2, -0.5, false)];
    mockApi({ detail: { ...DETAIL, articles: [a, b] } });
    await renderRouter(routes, { initialUrl: `/event/${EVENT_ID}` });

    const hidden = { includeHiddenElements: true };
    for (const axis of ['economic', 'government_alignment']) {
      const track = await screen.findByTestId(`track-${axis}`, hidden);
      await fireEvent(track, 'layout', { nativeEvent: { layout: { width: 300, height: 8 } } });
    }
    const style = (id: string) =>
      StyleSheet.flatten(screen.getAllByTestId(id, hidden)[0]!.props.style);
    const [first, second] = themes.light.colors.outlets;

    // Dot and swatch share the outlet's colour; filled when calibrated, hollow when not.
    for (const id of [`dot-${a.id}`, `swatch-${a.id}`]) {
      expect(style(id)).toMatchObject({ borderColor: first, backgroundColor: first });
    }
    for (const id of [`dot-${b.id}`, `swatch-${b.id}`]) {
      expect(style(id).borderColor).toBe(second);
      expect(style(id).backgroundColor).toBeUndefined();
    }
    // The same colour on every axis: each outlet's dots on both axes match.
    for (const [article, color] of [
      [a, first],
      [b, second],
    ] as const) {
      const dots = screen.getAllByTestId(`dot-${article.id}`, hidden);
      expect(dots).toHaveLength(2);
      for (const dot of dots) expect(StyleSheet.flatten(dot.props.style).borderColor).toBe(color);
    }

    // Nothing highlighted yet.
    expect(style(`dot-${a.id}`).opacity).toBe(0.85);
    // Pressing a row highlights its dots on every axis and fades the other outlet's.
    await fireEvent(screen.getAllByTestId(`row-${a.id}`)[0]!, 'pressIn');
    for (const dot of screen.getAllByTestId(`dot-${a.id}`, hidden)) {
      expect(StyleSheet.flatten(dot.props.style)).toMatchObject({ opacity: 1, zIndex: 1 });
    }
    for (const dot of screen.getAllByTestId(`dot-${b.id}`, hidden)) {
      expect(StyleSheet.flatten(dot.props.style).opacity).toBe(0.3);
    }
    // Its rows are marked too, without relying on colour.
    for (const row of screen.getAllByTestId(`row-${a.id}`)) {
      expect(StyleSheet.flatten(row.props.style).backgroundColor).toBe(themes.light.colors.surface);
    }
    expect(
      StyleSheet.flatten(screen.getAllByTestId(`row-${b.id}`)[0]!.props.style).backgroundColor,
    ).toBeUndefined();

    // Lifting the finger clears it.
    await fireEvent(screen.getAllByTestId(`row-${a.id}`)[0]!, 'pressOut');
    expect(style(`dot-${a.id}`).opacity).toBe(0.85);

    // Holding a dot highlights its outlet's rows, the same rule as a row.
    const dotB = screen.getAllByTestId(`dot-${b.id}`, hidden)[0]!;
    await fireEvent(dotB, 'pressIn');
    expect(
      StyleSheet.flatten(screen.getAllByTestId(`row-${b.id}`)[0]!.props.style).backgroundColor,
    ).toBe(themes.light.colors.surface);
    expect(style(`dot-${a.id}`).opacity).toBe(0.3);
    await fireEvent(dotB, 'pressOut');
    expect(style(`dot-${a.id}`).opacity).toBe(0.85);
  });

  it('keeps a hovered dot highlighted when it is clicked on web', async () => {
    const [a, b] = [ARTICLES[0]!, ARTICLES[1]!];
    mockApi({ detail: { ...DETAIL, articles: [a, b] } });
    await renderRouter(routes, { initialUrl: `/event/${EVENT_ID}` });

    const hidden = { includeHiddenElements: true };
    const track = await screen.findByTestId('track-government_alignment', hidden);
    await fireEvent(track, 'layout', { nativeEvent: { layout: { width: 300, height: 8 } } });
    const opacity = (id: string) =>
      StyleSheet.flatten(screen.getByTestId(id, hidden).props.style).opacity;
    const dot = screen.getByTestId(`dot-${a.id}`, hidden);

    await fireEvent(dot, 'hoverIn');
    expect(opacity(`dot-${a.id}`)).toBe(1);
    // A mouse click: press in, press out, press, all while the pointer stays on the dot.
    await fireEvent(dot, 'pressIn');
    await fireEvent(dot, 'pressOut');
    await fireEvent.press(dot);
    expect(opacity(`dot-${a.id}`)).toBe(1);
    expect(opacity(`dot-${b.id}`)).toBe(0.3);
    // Leaving the dot clears it.
    await fireEvent(dot, 'hoverOut');
    expect(opacity(`dot-${b.id}`)).toBe(0.85);
  });

  it('clears the highlight when a hovered or focused axis is turned off mid-hover', async () => {
    const both = (n: number, name: string, a: number, b: number) =>
      makeArticle(n, {
        source: { id: `00000000-0000-4000-9000-00000000000${n}`, name, url: 'https://x.test' },
        language: 'tr',
        country: 'TR',
        scores: [score('economic', a), score('social', null), score('government_alignment', b)],
      });
    const [a, b] = [both(1, 'Hürriyet Örnek', 0.4, 0.7), both(2, 'Sözcü Örnek', -0.2, -0.5)];
    mockApi({ detail: { ...DETAIL, articles: [a, b] } });
    await renderRouter(routes, { initialUrl: `/event/${EVENT_ID}` });

    const hidden = { includeHiddenElements: true };
    for (const axis of ['economic', 'government_alignment']) {
      const track = await screen.findByTestId(`track-${axis}`, hidden);
      await fireEvent(track, 'layout', { nativeEvent: { layout: { width: 300, height: 8 } } });
    }
    const opacity = (id: string) =>
      StyleSheet.flatten(screen.getAllByTestId(id, hidden)[0]!.props.style).opacity;
    const gov = within(screen.getByTestId('compare-government_alignment'));
    // Pointer on a dot and keyboard focus on a row, both on the axis about to go.
    await fireEvent(gov.getByTestId(`dot-${a.id}`, hidden), 'hoverIn');
    await fireEvent(gov.getByTestId(`row-${a.id}`), 'focus');
    expect(opacity(`dot-${b.id}`)).toBe(0.3);

    // The axis unmounts without hoverOut or blur ever firing.
    await act(() => updateAxisPrefs(() => ({ hidden: ['government_alignment'] })));
    expect(screen.queryByTestId('compare-government_alignment')).toBeNull();
    for (const article of [a, b]) {
      expect(opacity(`dot-${article.id}`)).toBe(0.85);
      expect(
        StyleSheet.flatten(screen.getByTestId(`row-${article.id}`).props.style).backgroundColor,
      ).toBeUndefined();
    }
  });

  it('keeps the highlight another axis holds when an axis is turned off mid-hover', async () => {
    const both = (n: number, name: string, a: number, b: number) =>
      makeArticle(n, {
        source: { id: `00000000-0000-4000-9000-00000000000${n}`, name, url: 'https://x.test' },
        language: 'tr',
        country: 'TR',
        scores: [score('economic', a), score('social', null), score('government_alignment', b)],
      });
    const [a, b] = [both(1, 'Hürriyet Örnek', 0.4, 0.7), both(2, 'Sözcü Örnek', -0.2, -0.5)];
    mockApi({ detail: { ...DETAIL, articles: [a, b] } });
    await renderRouter(routes, { initialUrl: `/event/${EVENT_ID}` });

    const hidden = { includeHiddenElements: true };
    for (const axis of ['economic', 'government_alignment']) {
      const track = await screen.findByTestId(`track-${axis}`, hidden);
      await fireEvent(track, 'layout', { nativeEvent: { layout: { width: 300, height: 8 } } });
    }
    const opacity = (id: string) =>
      StyleSheet.flatten(screen.getAllByTestId(id, hidden)[0]!.props.style).opacity;
    const economic = within(screen.getByTestId('compare-economic'));
    const gov = within(screen.getByTestId('compare-government_alignment'));
    // Pointer on outlet a on one axis, keyboard focus on outlet b on the other.
    const dotA = economic.getByTestId(`dot-${a.id}`, hidden);
    await fireEvent(dotA, 'hoverIn');
    await fireEvent(gov.getByTestId(`row-${b.id}`), 'focus');
    expect(opacity(`dot-${b.id}`)).toBe(1);
    // Focus leaving b falls back to a, which the pointer still holds.
    await fireEvent(gov.getByTestId(`row-${b.id}`), 'blur');
    expect(opacity(`dot-${a.id}`)).toBe(1);
    await fireEvent(gov.getByTestId(`row-${b.id}`), 'focus');

    // The focused axis unmounts without a blur: the hovered outlet stays highlighted.
    await act(() => updateAxisPrefs(() => ({ hidden: ['government_alignment'] })));
    expect(screen.queryByTestId('compare-government_alignment')).toBeNull();
    expect(opacity(`dot-${a.id}`)).toBe(1);
    expect(opacity(`dot-${b.id}`)).toBe(0.3);
    expect(StyleSheet.flatten(screen.getByTestId(`row-${a.id}`).props.style).backgroundColor).toBe(
      themes.light.colors.surface,
    );

    // Leaving the dot clears it.
    await fireEvent(dotA, 'hoverOut');
    expect(opacity(`dot-${b.id}`)).toBe(0.85);
  });

  it('drops the triggers of a dot or row that unmounts while its axis stays', async () => {
    const axis = DEMO_AXES.find((x) => x.id === 'government_alignment')!;
    const [a, b] = [ARTICLES[0]!, ARTICLES[1]!];
    const onHighlight = jest.fn();
    const ui = (articles: FeedItem[]) => (
      <EventAxisCompare
        axis={axis}
        event={{ articles, spread: DETAIL.spread }}
        colorOf={() => '#000'}
        highlighted={null}
        onHighlight={onHighlight}
      />
    );
    const view = await render(ui([a, b]));
    const hidden = { includeHiddenElements: true };
    await fireEvent(screen.getByTestId(`track-${axis.id}`, hidden), 'layout', {
      nativeEvent: { layout: { width: 300, height: 8 } },
    });
    // Pressed dot and focused row on outlet a, hovered row on outlet b.
    await fireEvent(screen.getByTestId(`dot-${a.id}`, hidden), 'pressIn');
    await fireEvent(screen.getByTestId(`row-${a.id}`), 'focus');
    await fireEvent(screen.getByTestId(`row-${b.id}`), 'hoverIn');
    expect(onHighlight).toHaveBeenLastCalledWith(b.source.id);

    // b's row and dot go: a still holds the highlight.
    await act(() => view.rerender(ui([a])));
    expect(onHighlight).toHaveBeenLastCalledWith(a.source.id);
    // a's go too: nothing is left on any element.
    await act(() => view.rerender(ui([])));
    expect(onHighlight).toHaveBeenLastCalledWith(null);
  });

  it('leaves no outlet highlighted after returning from a tapped row on touch', async () => {
    const [a, b] = [ARTICLES[0]!, ARTICLES[1]!];
    mockApi({ detail: { ...DETAIL, articles: [a, b] } });
    await renderRouter(
      { ...routes, 'story/[id]': () => null },
      { initialUrl: `/event/${EVENT_ID}` },
    );

    const hidden = { includeHiddenElements: true };
    const track = await screen.findByTestId('track-government_alignment', hidden);
    await fireEvent(track, 'layout', { nativeEvent: { layout: { width: 300, height: 8 } } });
    // A tap on touch: no hover and no focus, only press in, press out, press.
    const row = screen.getByTestId(`row-${a.id}`);
    await fireEvent(row, 'pressIn');
    await fireEvent(row, 'pressOut');
    await fireEvent.press(row);
    expect(screen).toHavePathname(`/story/${a.id}`);
    await act(() => router.back());

    expect(screen).toHavePathname(`/event/${EVENT_ID}`);
    for (const article of [a, b]) {
      expect(
        StyleSheet.flatten(screen.getByTestId(`dot-${article.id}`, hidden).props.style).opacity,
      ).toBe(0.85);
      expect(
        StyleSheet.flatten(screen.getByTestId(`row-${article.id}`).props.style).backgroundColor,
      ).toBeUndefined();
    }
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
