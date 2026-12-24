import type { FeedOrder, FeedPage, Filter } from '@unbiased/shared';
import { act, fireEvent, renderRouter, screen, waitFor } from 'expo-router/testing-library';
import { Platform } from 'react-native';

import { apiBaseUrl } from '@/api/client';
import { DEMO_AXES, DEMO_SOURCES } from '@/api/demo';
import TabsLayout from '@/app/(tabs)/_layout';
import FeedScreen from '@/app/(tabs)/index';
import RootLayout from '@/app/_layout';
import { balancedOrder, withAxisBalance } from '@/feed/balance';
import {
  filterChips,
  filterFromParams,
  filterToParams,
  orderFromParams,
  orderToParams,
  removeChip,
  setAxisBound,
  toggleValue,
} from '@/feed/urlFilter';
import { resources, setLocale } from '@/i18n';
import { makeArticle, mockFeedPages } from '@/test-utils/mockFeed';

// A Turkish reader: the chips must come out in Turkish.
jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'tr', languageTag: 'tr-TR' }],
}));

const routes = { _layout: RootLayout, '(tabs)/_layout': TabsLayout, '(tabs)/index': FeedScreen };
const tr = resources.tr.filters;
const SOURCE = '0b6f0d6e-1c1a-4a57-9a4e-6f4f0f0d2a10';

// A Turkish-language feed, filtered on every field.
const turkish: Filter = {
  sourceIds: [SOURCE],
  countries: ['TR'],
  languages: ['tr'],
  dateRange: { from: '2026-12-01T00:00:00+03:00', to: '2026-12-08T00:00:00+03:00' },
  eventIds: ['3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c'],
  topics: ['economy'],
  axisRanges: [
    { axis: 'economic', min: -0.5, max: 0.25 },
    { axis: 'government_alignment', min: 0.33 },
  ],
};

describe('filter in the URL', () => {
  it('round-trips through search params in the GET /feed encoding', () => {
    expect(filterFromParams(filterToParams(turkish))).toEqual(turkish);
    expect(filterToParams(turkish)).toMatchObject({
      countries: 'TR',
      languages: 'tr',
      'axis.economic': '-0.5,0.25',
      'axis.government_alignment': '0.33,',
    });
    expect(filterToParams({})).toEqual({});
    expect(filterFromParams({})).toEqual({});
  });

  it('round-trips the feed order and drops the parts the API would reject', () => {
    const order: FeedOrder = { sort: 'balanced', balance: [2, 1, 2] };
    expect(orderToParams(order)).toEqual({ sort: 'balanced', balance: '2,1,2' });
    expect(orderFromParams(orderToParams(order))).toEqual(order);
    expect(orderToParams({})).toEqual({});
    expect(orderFromParams({ sort: 'balanced', balance: '0,0,0' })).toEqual({ sort: 'balanced' });
    expect(orderFromParams({ sort: 'oldest', balance: '1,2,1' })).toEqual({});
    expect(orderFromParams({ balance: '1,2,1' })).toEqual({});
  });

  it('round-trips a per-axis balance target with sort=balanced', () => {
    const order: FeedOrder = {
      sort: 'balanced',
      balance: [1, 1, 1],
      axisBalance: { economic: [2, 1, 2], government_alignment: [1, 0, 1] },
    };
    expect(orderToParams(order)).toEqual({
      sort: 'balanced',
      balance: '1,1,1',
      'balance.economic': '2,1,2',
      'balance.government_alignment': '1,0,1',
    });
    expect(orderFromParams(orderToParams(order))).toEqual(order);
    // Through a shared link, next to filter params.
    const link = new URL(
      `https://unbiased.example/?${new URLSearchParams({ ...filterToParams(turkish), ...orderToParams(order) })}`,
    );
    expect(orderFromParams(Object.fromEntries(link.searchParams))).toEqual(order);
    // Expo Router may give a repeated param as an array; the first value wins.
    expect(orderFromParams({ sort: 'balanced', 'balance.social': ['1,2,1', '0,0,0'] })).toEqual({
      sort: 'balanced',
      axisBalance: { social: [1, 2, 1] },
    });
  });

  it('a balance preset keeps per-axis targets of a balanced order', () => {
    const axisBalance = { economic: [2, 1, 2] };
    expect(balancedOrder([1, 2, 1], { sort: 'balanced', axisBalance })).toEqual({
      sort: 'balanced',
      balance: [1, 2, 1],
      axisBalance,
    });
    expect(balancedOrder([1, 1, 1], { sort: 'balanced', balance: [2, 1, 2], axisBalance })).toEqual(
      { sort: 'balanced', axisBalance },
    );
    expect(balancedOrder([2, 1, 2], {})).toEqual({ sort: 'balanced', balance: [2, 1, 2] });
    expect(balancedOrder([1, 1, 1], { sort: 'balanced', axisBalance: {} })).toEqual({
      sort: 'balanced',
    });
  });

  it('sets and clears one axis target, only on a balanced order', () => {
    const order: FeedOrder = { sort: 'balanced', balance: [1, 2, 1] };
    const set = withAxisBalance(order, 'economic', [2, 1, 2]);
    expect(set).toEqual({
      sort: 'balanced',
      balance: [1, 2, 1],
      axisBalance: { economic: [2, 1, 2] },
    });
    const both = withAxisBalance(set, 'social', [1, 1, 1]);
    expect(both.axisBalance).toEqual({ economic: [2, 1, 2], social: [1, 1, 1] });
    expect(withAxisBalance(both, 'economic', undefined).axisBalance).toEqual({ social: [1, 1, 1] });
    // Clearing the last target drops axisBalance, so the URL has no empty balance.<axis>.
    expect(withAxisBalance(set, 'economic', undefined)).toEqual(order);
    expect(withAxisBalance({}, 'economic', [2, 1, 2])).toEqual({});
    expect(withAxisBalance(order, 'economic', [0, 0, 0])).toEqual(order);
  });

  it('rejects an unknown or invalid balance.<id>, keeping sort', () => {
    expect(
      orderFromParams({
        sort: 'balanced',
        'balance.economic': '2,1,2',
        'balance.cultural': '1,1,1',
      }),
    ).toEqual({ sort: 'balanced' });
    expect(orderFromParams({ sort: 'balanced', 'balance.economic': '0,0,0' })).toEqual({
      sort: 'balanced',
    });
    expect(orderFromParams({ sort: 'newest', 'balance.economic': '2,1,2' })).toEqual({
      sort: 'newest',
    });
  });

  it('round-trips through a URL as a shared link', () => {
    const link = new URL(
      `https://unbiased.example/?${new URLSearchParams(filterToParams(turkish))}`,
    );
    expect(filterFromParams(Object.fromEntries(link.searchParams))).toEqual(turkish);
  });

  it('drops only the fields the API would reject', () => {
    const filter = filterFromParams({
      countries: 'tr',
      languages: 'tr,en',
      from: 'yesterday',
      'axis.economic': '2,',
      'axis.social': ',0',
    });
    expect(filter).toEqual({ languages: ['tr', 'en'], axisRanges: [{ axis: 'social', max: 0 }] });
  });

  // A shared link is read as strictly as GET /feed reads it: one bad group is dropped whole
  // and the rest of the filter survives.
  describe('strict decoding of a shared link', () => {
    const rest = { countries: 'TR', languages: 'tr', 'axis.social': ',0' };
    const restFilter: Filter = {
      countries: ['TR'],
      languages: ['tr'],
      axisRanges: [{ axis: 'social', max: 0 }],
    };

    it('drops a source list with an empty entry', () => {
      expect(filterFromParams({ ...rest, sourceIds: `${SOURCE},,${SOURCE}` })).toEqual(restFilter);
    });

    it('drops an axis bound that is not a plain decimal', () => {
      expect(filterFromParams({ ...rest, 'axis.economic': '0x1,' })).toEqual(restFilter);
      expect(filterFromParams({ ...rest, 'axis.economic': ',0x1' })).toEqual(restFilter);
    });

    it('drops the whole date range when one end is empty', () => {
      const to = '2026-12-08T00:00:00+03:00';
      expect(filterFromParams({ ...rest, from: '', to })).toEqual(restFilter);
    });
  });
});

describe('filter chips', () => {
  it('has one chip per constraint, each removable on its own', () => {
    const chips = filterChips(turkish);
    expect(chips).toHaveLength(9);
    let filter = turkish;
    for (const chip of chips) {
      const before = filterChips(filter).length;
      filter = removeChip(filter, chip);
      expect(filterChips(filter)).toHaveLength(before - 1);
    }
    expect(filter).toEqual({});
  });

  it('toggles a value of a list on and off, omitting an emptied list', () => {
    expect(toggleValue({}, 'languages', 'tr')).toEqual({ languages: ['tr'] });
    expect(toggleValue({ languages: ['tr'] }, 'languages', 'tr')).toEqual({});
  });

  it('sets either end of an axis range, keeping the other end and the other axes', () => {
    let filter = setAxisBound(turkish, 'social', 'max', 0.3);
    expect(filter.axisRanges).toEqual([
      { axis: 'economic', min: -0.5, max: 0.25 },
      { axis: 'social', max: 0.3 },
      { axis: 'government_alignment', min: 0.33 },
    ]);
    filter = setAxisBound(filter, 'social', 'min', -0.6);
    expect(filter.axisRanges?.[1]).toEqual({ axis: 'social', min: -0.6, max: 0.3 });
    // A lower bound above the upper one opens the upper end.
    expect(setAxisBound(filter, 'social', 'min', 0.6).axisRanges?.[1]).toEqual({
      axis: 'social',
      min: 0.6,
    });
    // Opening both ends removes the range.
    filter = setAxisBound(
      setAxisBound(filter, 'social', 'min', undefined),
      'social',
      'max',
      undefined,
    );
    expect(filter).toEqual(turkish);
    expect(setAxisBound({}, 'economic', 'min', undefined)).toEqual({});
  });

  it('keeps the other end of the date range', () => {
    expect(removeChip(turkish, { kind: 'from', value: '' }).dateRange).toEqual({
      to: '2026-12-08T00:00:00+03:00',
    });
  });
});

describe('feed filters on screen', () => {
  // The app's URL (the address bar on web).
  let view: Awaited<ReturnType<typeof renderRouter>>;
  const urlParams = () => new URLSearchParams(view.getPathnameWithParams().split('?')[1]);

  const url = '/?countries=TR&languages=tr&from=2026-12-01T12%3A00%3A00Z&axis.economic=-1%2C-0.33';

  it('names countries and languages without Intl.DisplayNames, as on Hermes (#727)', async () => {
    const displayNames = Intl.DisplayNames;
    // Hermes on iOS and Android ships no Intl.DisplayNames.
    delete (Intl as { DisplayNames?: unknown }).DisplayNames;
    try {
      mockFeedPages({ items: [makeArticle(1)], nextCursor: null });
      const feedFetch = global.fetch;
      global.fetch = (async (url: string) =>
        new URL(url, 'http://test.invalid').pathname.endsWith('/sources')
          ? ({ ok: true, status: 200, json: async () => ({ sources: DEMO_SOURCES }) } as Response)
          : feedFetch(url)) as typeof fetch;
      view = await renderRouter(routes, { initialUrl: '/' });
      await screen.findByText('Story 1');
      await act(async () => fireEvent.press(screen.getByLabelText(tr.open)));

      // DEMO_SOURCES include a Belgian (BE) outlet and Turkish-language (tr) ones.
      expect((await screen.findAllByText('Belçika')).length).toBeGreaterThan(0);
      expect(screen.getAllByText('Türkçe').length).toBeGreaterThan(0);
      expect(screen.queryByText('BE')).toBeNull();

      await act(async () => void (await setLocale('en')));
      expect(screen.getAllByText('Belgium').length).toBeGreaterThan(0);
      expect(screen.getAllByText('Turkish').length).toBeGreaterThan(0);
      expect(screen.queryByText('Belçika')).toBeNull();
    } finally {
      (Intl as { DisplayNames?: unknown }).DisplayNames = displayNames;
      await act(async () => void (await setLocale('tr')));
    }
  });

  it('reads the filter from the URL, shows Turkish chips and removes them one by one', async () => {
    const fetchMock = mockFeedPages({
      items: [makeArticle(1, { title: 'Meclis bütçeyi kabul etti', language: 'tr' })],
      nextCursor: null,
    });
    view = await renderRouter(routes, { initialUrl: url });
    await screen.findByText('Meclis bütçeyi kabul etti');

    const query = new URL(fetchMock.mock.calls[0]![0]).searchParams;
    expect(fetchMock.mock.calls[0]![0].startsWith(`${apiBaseUrl}/feed?`)).toBe(true);
    expect(query.get('countries')).toBe('TR');
    expect(query.get('languages')).toBe('tr');
    expect(query.get('from')).toBe('2026-12-01T12:00:00Z');
    expect(query.get('axis.economic')).toBe('-1,-0.33');

    // Names come from Intl in the UI language, the axis name from GET /axes.
    expect(screen.getByLabelText('Filtreyi kaldır: Türkiye')).toBeTruthy();
    expect(screen.getByLabelText('Filtreyi kaldır: Türkçe')).toBeTruthy();
    expect(screen.getByLabelText('Filtreyi kaldır: 01.12.2026 tarihinden beri')).toBeTruthy();
    expect(await screen.findByLabelText(/^Filtreyi kaldır: Ekonomik: /)).toBeTruthy();

    await act(async () => fireEvent.press(screen.getByLabelText('Filtreyi kaldır: Türkiye')));

    expect(screen.queryByLabelText('Filtreyi kaldır: Türkiye')).toBeNull();
    expect(urlParams().has('countries')).toBe(false);
    expect(urlParams().get('languages')).toBe('tr');
    const last = new URL(fetchMock.mock.calls.at(-1)![0]).searchParams;
    expect(last.has('countries')).toBe(false);
    expect(last.get('languages')).toBe('tr');
  });

  it('opens the sheet and writes a choice to the URL', async () => {
    const fetchMock = mockFeedPages({ items: [makeArticle(1)], nextCursor: null });
    view = await renderRouter(routes, { initialUrl: '/' });
    await screen.findByText('Story 1');

    await act(async () => fireEvent.press(screen.getByLabelText(tr.open)));
    expect(screen.getByTestId('filter-sheet')).toBeTruthy();

    await act(async () =>
      fireEvent.press(screen.getByLabelText(tr.lastDays_other.replace('{{count}}', '7'))),
    );

    const from = urlParams().get('from');
    expect(Date.now() - Date.parse(from!)).toBeGreaterThanOrEqual(7 * 24 * 60 * 60 * 1000);
    expect(new URL(fetchMock.mock.calls.at(-1)![0]).searchParams.get('from')).toBe(from);
    expect(screen.getByLabelText(tr.lastDays_other.replace('{{count}}', '7'))).toBeChecked();

    await act(async () => fireEvent.press(screen.getByLabelText(tr.clear)));
    expect(urlParams().toString()).toBe('');
  });

  it('filters by several categories, with Turkish labels and removable chips', async () => {
    const fetchMock = mockFeedPages({ items: [makeArticle(1)], nextCursor: null });
    view = await renderRouter(routes, { initialUrl: '/' });
    await screen.findByText('Story 1');
    await act(async () => fireEvent.press(screen.getByLabelText(tr.open)));
    expect(screen.getByText(tr.categories)).toBeTruthy();

    await act(async () => fireEvent.press(screen.getByLabelText('Ekonomi')));
    await act(async () => fireEvent.press(screen.getByLabelText('Bilim ve Teknoloji')));
    expect(urlParams().get('topics')).toBe('economy,science-tech');
    expect(new URL(fetchMock.mock.calls.at(-1)![0]).searchParams.get('topics')).toBe(
      'economy,science-tech',
    );
    expect(screen.getByLabelText('Ekonomi')).toBeChecked();
    expect(screen.getByLabelText('Spor')).not.toBeChecked();

    const chip = tr.remove.replace('{{label}}', 'Ekonomi');
    await act(async () => fireEvent.press(screen.getByLabelText(chip)));
    expect(urlParams().get('topics')).toBe('science-tech');
  });

  it('names categories in English, and one it does not know', async () => {
    mockFeedPages({ items: [makeArticle(1)], nextCursor: null });
    view = await renderRouter(routes, { initialUrl: '/?topics=arts-culture,retired' });
    await screen.findByText('Story 1');
    await act(async () => setLocale('en'));
    expect(screen.getByText('Arts & Culture ✕')).toBeTruthy();
    expect(screen.getByText(`${resources.en.filters.unknownCategory} ✕`)).toBeTruthy();
    await act(async () => setLocale('tr'));
  });

  it('sets an axis range with Turkish pole labels and removes it with "Any"', async () => {
    const fetchMock = mockFeedPages({
      items: [makeArticle(1, { title: 'Merkez Bankası faizi sabit tuttu', language: 'tr' })],
      nextCursor: null,
    });
    view = await renderRouter(routes, { initialUrl: '/' });
    await screen.findByText('Merkez Bankası faizi sabit tuttu');
    await act(async () => fireEvent.press(screen.getByLabelText(tr.open)));

    // Labels come from GET /axes in Turkish.
    const bound = (end: string, value: string) => `Ekonomik, ${end}: ${value}`;
    const num = (n: number) => n.toLocaleString('tr');
    expect(await screen.findByText('Ekonomik')).toBeTruthy();
    expect(screen.getByLabelText(bound(tr.min, 'Sol uç'))).toBeTruthy();
    expect(screen.getByLabelText(bound(tr.max, 'Sağ uç'))).toBeTruthy();
    expect(screen.getByLabelText('Ekonomik: her konum')).toBeChecked();
    expect(num(-0.3)).not.toBe('-0.3'); // Turkish decimal comma

    await act(async () => fireEvent.press(screen.getByLabelText(bound(tr.min, num(-0.3)))));
    expect(urlParams().get('axis.economic')).toBe('-0.3,');
    await act(async () => fireEvent.press(screen.getByLabelText(bound(tr.max, num(0.6)))));
    expect(urlParams().get('axis.economic')).toBe('-0.3,0.6');
    expect(screen.getByLabelText(bound(tr.max, num(0.6)))).toBeChecked();
    expect(screen.getByLabelText('Ekonomik: her konum')).not.toBeChecked();
    expect(new URL(fetchMock.mock.calls.at(-1)![0]).searchParams.get('axis.economic')).toBe(
      '-0.3,0.6',
    );

    // The pole opens that end again.
    await act(async () => fireEvent.press(screen.getByLabelText(bound(tr.min, 'Sol uç'))));
    expect(urlParams().get('axis.economic')).toBe(',0.6');

    await act(async () => fireEvent.press(screen.getByLabelText('Ekonomik: her konum')));
    // The unfiltered feed comes back from the query cache, so only the URL changes.
    expect(urlParams().has('axis.economic')).toBe(false);
    expect(screen.queryByLabelText(/^Filtreyi kaldır: Ekonomik/)).toBeNull();
  });

  it('switches to a balanced order, changes its target and shows the new mix', async () => {
    // The API answers each order with its own mix of the same stories.
    const page = (...ns: number[]) => ({ items: ns.map((n) => makeArticle(n)), nextCursor: null });
    const mixes: Record<string, FeedPage> = {
      '': page(1, 2, 3, 4),
      'balanced:': page(1, 3, 2, 4),
      'balanced:1,2,1': page(3, 1, 4, 2),
    };
    const fetchMock = mockFeedPages(page(1, 2, 3, 4));
    fetchMock.mockImplementation(async (url: string) => {
      const { searchParams } = new URL(url);
      const key = searchParams.has('sort')
        ? `${searchParams.get('sort')}:${searchParams.get('balance') ?? ''}`
        : '';
      return { ok: true, status: 200, json: async () => mixes[key] } as Response;
    });
    const titles = () => screen.getAllByText(/^Story \d$/).map((node) => node.props.children);
    view = await renderRouter(routes, { initialUrl: '/?languages=tr' });
    await screen.findByText('Story 1');
    expect(titles()).toEqual(['Story 1', 'Story 2', 'Story 3', 'Story 4']);
    await act(async () => fireEvent.press(screen.getByLabelText(tr.open)));
    expect(screen.getByLabelText(tr.newest)).toBeChecked();
    expect(screen.queryByText(tr.balanceTarget)).toBeNull();

    await act(async () => fireEvent.press(screen.getByLabelText(tr.balanced)));
    expect(urlParams().get('sort')).toBe('balanced');
    expect(urlParams().get('languages')).toBe('tr');
    expect(screen.getByLabelText(tr.balanceEven)).toBeChecked();
    let query = new URL(fetchMock.mock.calls.at(-1)![0]).searchParams;
    expect(query.get('sort')).toBe('balanced');
    expect(query.has('balance')).toBe(false);
    expect(await screen.findByLabelText('Filtreyi kaldır: Dengeli: Eşit karışım')).toBeTruthy();
    await waitFor(() => expect(titles()).toEqual(['Story 1', 'Story 3', 'Story 2', 'Story 4']));

    await act(async () => fireEvent.press(screen.getByLabelText(tr.balanceCentre)));
    expect(urlParams().get('balance')).toBe('1,2,1');
    query = new URL(fetchMock.mock.calls.at(-1)![0]).searchParams;
    expect(query.get('balance')).toBe('1,2,1');
    expect(query.get('languages')).toBe('tr');
    expect(screen.getByLabelText(tr.balanceCentre)).toBeChecked();
    await waitFor(() => expect(titles()).toEqual(['Story 3', 'Story 1', 'Story 4', 'Story 2']));

    // Clearing the filter keeps the order; the order chip goes back to newest first.
    await act(async () => fireEvent.press(screen.getByLabelText(tr.clear)));
    expect(urlParams().toString()).toBe('sort=balanced&balance=1%2C2%2C1');
    await act(async () =>
      fireEvent.press(screen.getByLabelText('Filtreyi kaldır: Dengeli: Daha çok merkez')),
    );
    expect(urlParams().toString()).toBe('');
  });

  it('a preset sets the target for every other axis and keeps per-axis targets', async () => {
    const fetchMock = mockFeedPages({ items: [makeArticle(1)], nextCursor: null });
    view = await renderRouter(routes, {
      initialUrl: '/?sort=balanced&balance.economic=2%2C1%2C2',
    });
    await screen.findByText('Story 1');
    await act(async () => fireEvent.press(screen.getByLabelText(tr.open)));
    const kept = tr.axisTargetsKept_one.replace('{{count}}', '1');
    expect(screen.getByText(kept)).toBeTruthy();

    await act(async () => fireEvent.press(screen.getByLabelText(tr.balanceCentre)));
    expect(urlParams().get('balance')).toBe('1,2,1');
    expect(urlParams().get('balance.economic')).toBe('2,1,2');
    const query = new URL(fetchMock.mock.calls.at(-1)![0]).searchParams;
    expect(query.get('balance')).toBe('1,2,1');
    expect(query.get('balance.economic')).toBe('2,1,2');
    expect(screen.getByLabelText(tr.balanceCentre)).toBeChecked();
    expect(screen.getByText(kept)).toBeTruthy();
    expect(resources.en.filters.axisTargetsKept_other).toBeTruthy();

    // Newest first has no targets at all; going back to balanced starts from none.
    await act(async () => fireEvent.press(screen.getByLabelText(tr.newest)));
    expect(urlParams().toString()).toBe('');
    await act(async () => fireEvent.press(screen.getByLabelText(tr.balanced)));
    expect(urlParams().toString()).toBe('sort=balanced');
    expect(screen.queryByText(kept)).toBeNull();
  });

  it('sets and clears a per-axis target in the sheet, in Turkish', async () => {
    const fetchMock = mockFeedPages({ items: [makeArticle(1)], nextCursor: null });
    view = await renderRouter(routes, { initialUrl: '/?languages=tr' });
    await screen.findByText('Story 1');
    await act(async () => fireEvent.press(screen.getByLabelText(tr.open)));
    // Newest first has no targets to edit.
    expect(screen.queryByText(tr.axisBalance)).toBeNull();

    await act(async () => fireEvent.press(screen.getByLabelText(tr.balanced)));
    expect(screen.getByText(tr.axisBalance)).toBeTruthy();
    const saved = resources.tr.savedFeeds;
    const target = (axis: string, label: string) =>
      saved.axisTarget.replace('{{axis}}', axis).replace('{{target}}', label);
    // Axis names come from GET /axes in Turkish.
    const follow = await screen.findByLabelText(target('Ekonomik', saved.followFeedTarget));
    expect(follow).toBeChecked();

    await act(async () =>
      fireEvent.press(screen.getByLabelText(target('Ekonomik', tr.balanceEdges))),
    );
    expect(urlParams().get('balance.economic')).toBe('2,1,2');
    expect(urlParams().get('languages')).toBe('tr');
    let query = new URL(fetchMock.mock.calls.at(-1)![0]).searchParams;
    expect(query.get('sort')).toBe('balanced');
    expect(query.get('balance.economic')).toBe('2,1,2');
    expect(screen.getByLabelText(target('Ekonomik', tr.balanceEdges))).toBeChecked();
    expect(screen.getByLabelText(target('Ekonomik', saved.followFeedTarget))).not.toBeChecked();
    expect(screen.getByText(tr.axisTargetsKept_one.replace('{{count}}', '1'))).toBeTruthy();

    // A preset for the feed keeps the axis's own target.
    await act(async () => fireEvent.press(screen.getByLabelText(tr.balanceCentre)));
    expect(urlParams().get('balance')).toBe('1,2,1');
    expect(urlParams().get('balance.economic')).toBe('2,1,2');

    // Clearing it makes the axis follow the feed's target again.
    await act(async () =>
      fireEvent.press(screen.getByLabelText(target('Ekonomik', saved.followFeedTarget))),
    );
    expect(urlParams().has('balance.economic')).toBe(false);
    expect(urlParams().get('balance')).toBe('1,2,1');
    query = new URL(fetchMock.mock.calls.at(-1)![0]).searchParams;
    expect(query.has('balance.economic')).toBe(false);
    expect(screen.getByLabelText(target('Ekonomik', saved.followFeedTarget))).toBeChecked();
  });

  describe.each(['ios', 'web'] as const)('closing the sheet (%s layout)', (os) => {
    beforeEach(() => {
      jest.replaceProperty(Platform, 'OS', os);
    });

    it('closes on a backdrop tap but not on a tap inside the sheet', async () => {
      mockFeedPages({ items: [makeArticle(1)], nextCursor: null });
      view = await renderRouter(routes, { initialUrl: '/' });
      await screen.findByText('Story 1');
      await act(async () => fireEvent.press(screen.getByLabelText(tr.open)));
      expect(screen.getByTestId('filter-sheet')).toBeTruthy();

      // Taps on the sheet and on its title stay inside it.
      await act(async () => fireEvent.press(screen.getByTestId('filter-sheet')));
      await act(async () => fireEvent.press(screen.getByText(tr.title)));
      expect(screen.getByTestId('filter-sheet')).toBeTruthy();

      expect(tr.close).toBe('Filtreleri kapat');
      await act(async () => fireEvent.press(screen.getByRole('button', { name: tr.close })));
      expect(screen.queryByTestId('filter-sheet')).toBeNull();
    });
  });

  describe('axis controls while GET /axes is pending or failing', () => {
    // GET /axes answers through `axes`; everything else goes to the feed mock.
    const mockAxes = (axes: () => Promise<Response>) => {
      const feedFetch = global.fetch;
      let calls = 0;
      global.fetch = (async (url: string) => {
        if (!new URL(url, 'http://test.invalid').pathname.endsWith('/axes')) return feedFetch(url);
        calls++;
        return axes();
      }) as typeof fetch;
      return () => calls;
    };

    it('shows a Turkish loading indicator in place of the axis controls', async () => {
      mockFeedPages({ items: [makeArticle(1)], nextCursor: null });
      mockAxes(() => new Promise<Response>(() => {})); // never answers
      view = await renderRouter(routes, { initialUrl: '/' });
      await screen.findByText('Story 1');

      await act(async () => fireEvent.press(screen.getByLabelText(tr.open)));
      expect(screen.getByLabelText(tr.axesLoading)).toBeTruthy();
      expect(tr.axesLoading).toBe('Yanlılık eksenleri yükleniyor');
      expect(screen.queryByText('Ekonomik')).toBeNull();
      expect(screen.queryByText(tr.axesError)).toBeNull();
    });

    it('shows a Turkish error with a retry that refetches the axes', async () => {
      mockFeedPages({ items: [makeArticle(1)], nextCursor: null });
      let fail = true;
      const axesCalls = mockAxes(async () => {
        if (fail) throw new TypeError('fetch failed');
        return { ok: true, status: 200, json: async () => ({ axes: DEMO_AXES }) } as Response;
      });
      view = await renderRouter(routes, { initialUrl: '/' });
      await screen.findByText('Story 1');

      await act(async () => fireEvent.press(screen.getByLabelText(tr.open)));
      // The query client retries once before giving up.
      expect(await screen.findByText(tr.axesError, {}, { timeout: 5000 })).toBeTruthy();
      expect(tr.axesError).toBe('Yanlılık eksenleri yüklenemedi');
      expect(screen.queryByText('Ekonomik')).toBeNull();
      expect(screen.queryByLabelText(tr.axesLoading)).toBeNull();
      const before = axesCalls();

      fail = false;
      await act(async () => fireEvent.press(screen.getByRole('button', { name: tr.retry })));
      expect(await screen.findByText('Ekonomik')).toBeTruthy();
      expect(axesCalls()).toBe(before + 1);
      expect(screen.queryByText(tr.axesError)).toBeNull();
    });
  });

  describe('event picker', () => {
    const DEPREM = '3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c';
    const ASGARI = '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
    const SECIM = '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b';
    const event = (id: string, title: string | null, articleCount: number) => ({
      id,
      title,
      articleCount,
      sourceCount: 2,
      firstSeenAt: '2026-12-08T09:00:00+03:00',
      lastSeenAt: '2026-12-09T18:30:00+03:00',
    });
    // GET /events in two pages, Turkish titles; returns the URLs it was called with.
    const mockEvents = () => {
      const calls: URL[] = [];
      const feedFetch = global.fetch;
      global.fetch = (async (url: string) => {
        const parsed = new URL(url, 'http://test.invalid');
        if (!parsed.pathname.endsWith('/events')) return feedFetch(url);
        calls.push(parsed);
        const page = parsed.searchParams.has('cursor')
          ? { items: [event(SECIM, null, 2)], nextCursor: null }
          : {
              items: [
                event(DEPREM, 'Deprem bölgesinde konut teslimi', 12),
                event(ASGARI, 'Asgari ücrete ara zam', 1),
              ],
              nextCursor: 'c1',
            };
        return { ok: true, status: 200, json: async () => page } as Response;
      }) as typeof fetch;
      return calls;
    };

    it('lists events for the reader, picks several and removes them as chips', async () => {
      const fetchMock = mockFeedPages({
        items: [makeArticle(1, { title: 'Deprem konutları teslim edildi', language: 'tr' })],
        nextCursor: null,
      });
      const calls = mockEvents();
      view = await renderRouter(routes, { initialUrl: '/?countries=TR&languages=tr' });
      await screen.findByText('Deprem konutları teslim edildi');
      expect(calls).toHaveLength(0); // nothing loads until the sheet opens

      await act(async () => fireEvent.press(screen.getByLabelText(tr.open)));
      const deprem = await screen.findByLabelText('Deprem bölgesinde konut teslimi (12 haber)');
      expect(calls[0]!.searchParams.get('countries')).toBe('TR');
      expect(calls[0]!.searchParams.get('languages')).toBe('tr');

      await act(async () => fireEvent.press(deprem));
      await act(async () =>
        fireEvent.press(screen.getByLabelText('Asgari ücrete ara zam (1 haber)')),
      );
      expect(urlParams().get('eventIds')).toBe(`${DEPREM},${ASGARI}`);
      expect(new URL(fetchMock.mock.calls.at(-1)![0]).searchParams.get('eventIds')).toBe(
        `${DEPREM},${ASGARI}`,
      );
      expect(screen.getByLabelText('Deprem bölgesinde konut teslimi (12 haber)')).toBeChecked();
      expect(screen.getByLabelText('Filtreyi kaldır: Asgari ücrete ara zam')).toBeTruthy();

      // The next page follows the cursor; an untitled event gets a Turkish placeholder.
      await act(async () => fireEvent.press(screen.getByLabelText(tr.moreEvents)));
      expect(await screen.findByLabelText(`${tr.untitledEvent} (2 haber)`)).toBeTruthy();
      expect(calls.at(-1)!.searchParams.get('cursor')).toBe('c1');

      await act(async () =>
        fireEvent.press(screen.getByLabelText('Filtreyi kaldır: Deprem bölgesinde konut teslimi')),
      );
      expect(urlParams().get('eventIds')).toBe(ASGARI);
      expect(screen.getByLabelText('Deprem bölgesinde konut teslimi (12 haber)')).not.toBeChecked();
    });

    it('orders the sheet with events last and asks for 5 events before More events', async () => {
      mockFeedPages({ items: [makeArticle(1)], nextCursor: null });
      const calls = mockEvents();
      // Sources to pick from, so the Sources, Countries and Languages sections show.
      const apiFetch = global.fetch;
      global.fetch = (async (url: string) =>
        new URL(url, 'http://test.invalid').pathname.endsWith('/sources')
          ? ({ ok: true, status: 200, json: async () => ({ sources: DEMO_SOURCES }) } as Response)
          : apiFetch(url)) as typeof fetch;
      view = await renderRouter(routes, { initialUrl: '/?sort=balanced' });
      await screen.findByText('Story 1');
      await act(async () => fireEvent.press(screen.getByLabelText(tr.open)));
      await screen.findByLabelText('Deprem bölgesinde konut teslimi (12 haber)');
      await screen.findByLabelText('Ekonomik: her konum');

      expect(calls[0]!.searchParams.get('limit')).toBe('5');
      expect(screen.getByLabelText(tr.moreEvents)).toBeTruthy();

      // Section titles, top to bottom, as rendered in the sheet. An axis name also titles a
      // row of the per-axis balance editor under Order, so its range section is the last match.
      const texts = screen
        .getByTestId('filter-sheet')
        .queryAll((node) => node.type === 'Text')
        .map((node) => node.children.filter((child) => typeof child === 'string').join(''));
      const axisRanges = DEMO_AXES.map((axis) => texts.lastIndexOf(axis.name.tr ?? ''));
      const positions = [
        texts.indexOf(tr.order),
        texts.indexOf(tr.balanceTarget),
        texts.indexOf(tr.date),
        texts.indexOf(tr.sources),
        texts.indexOf(tr.countries),
        texts.indexOf(tr.languages),
        ...axisRanges,
        texts.indexOf(tr.events),
      ];
      expect(positions).not.toContain(-1);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
    });

    it('titles the chips of a shared link without opening the sheet', async () => {
      mockFeedPages({ items: [makeArticle(1)], nextCursor: null });
      mockEvents();
      view = await renderRouter(routes, { initialUrl: `/?eventIds=${ASGARI},${SECIM}` });
      expect(await screen.findByLabelText('Filtreyi kaldır: Asgari ücrete ara zam')).toBeTruthy();
      // Not in the first page of recent events: the generic label stands in.
      expect(screen.getByLabelText(`Filtreyi kaldır: ${tr.event}`)).toBeTruthy();
    });

    it('translates the placeholder of a picked untitled event after a language switch', async () => {
      const en = resources.en.filters;
      await act(async () => void (await setLocale('en')));
      try {
        mockFeedPages({ items: [makeArticle(1)], nextCursor: null });
        mockEvents();
        view = await renderRouter(routes, { initialUrl: '/?countries=TR' });
        await screen.findByText('Story 1');

        // Pick the untitled event from the second page, in English.
        await act(async () => fireEvent.press(screen.getByLabelText(en.open)));
        await screen.findByLabelText('Deprem bölgesinde konut teslimi (12 stories)');
        await act(async () => fireEvent.press(screen.getByLabelText(en.moreEvents)));
        await act(async () =>
          fireEvent.press(await screen.findByLabelText(`${en.untitledEvent} (2 stories)`)),
        );
        expect(urlParams().get('eventIds')).toBe(SECIM);

        // A new event list without it: the chip falls back to the title it was picked with.
        await act(async () => fireEvent.press(screen.getByLabelText('Remove filter: Türkiye')));
        expect(screen.queryByLabelText(`${en.untitledEvent} (2 stories)`)).toBeNull();
        expect(screen.getByLabelText(`Remove filter: ${en.untitledEvent}`)).toBeTruthy();

        await act(async () => void (await setLocale('tr')));
        expect(screen.getByLabelText(`Filtreyi kaldır: ${tr.untitledEvent}`)).toBeTruthy();
      } finally {
        await act(async () => void (await setLocale('tr')));
      }
    });
  });
});
