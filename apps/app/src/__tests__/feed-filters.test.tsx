import type { Filter } from '@unbiased/shared';
import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';

import { apiBaseUrl } from '@/api/client';
import TabsLayout from '@/app/(tabs)/_layout';
import FeedScreen from '@/app/(tabs)/index';
import RootLayout from '@/app/_layout';
import {
  filterChips,
  filterFromParams,
  filterToParams,
  removeChip,
  setAxisBound,
  toggleValue,
} from '@/feed/urlFilter';
import { resources } from '@/i18n';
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
});

describe('filter chips', () => {
  it('has one chip per constraint, each removable on its own', () => {
    const chips = filterChips(turkish);
    expect(chips).toHaveLength(8);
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
});
