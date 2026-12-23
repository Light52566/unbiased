import type { FeedPage, Source } from '@unbiased/shared';
import { router } from 'expo-router';
import { act, fireEvent, renderRouter, screen, waitFor } from 'expo-router/testing-library';

import { apiBaseUrl } from '@/api/client';
import { DEMO_SOURCES, demoFeedPage } from '@/api/demo';
import TabsLayout from '@/app/(tabs)/_layout';
import FeedScreen from '@/app/(tabs)/index';
import RootLayout from '@/app/_layout';
import SettingsScreen from '@/app/(tabs)/settings';
import SourcesScreen from '@/app/sources';
import { resources } from '@/i18n';
import { parsePrefs, serializePrefs } from '@/sources/prefs';
import { defaultSourceIds, detectRegion } from '@/sources/region';
import { readStored, writeStored } from '@/sources/storage';
import { makeArticle } from '@/test-utils/mockFeed';

// A phone set to Turkish in Türkiye.
jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'tr', languageTag: 'tr-TR', regionCode: 'TR' }],
}));

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': FeedScreen,
  '(tabs)/settings': SettingsScreen,
  sources: SourcesScreen,
};
const tr = resources.tr;

const source = (n: number, overrides: Partial<Source> = {}): Source => ({
  id: `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`,
  name: `Source ${n}`,
  url: `https://example.com/${n}`,
  country: 'US',
  language: 'en',
  ownership: null,
  isCurated: true,
  ...overrides,
});
const daily = source(1, { name: 'Sample Daily' });
const haber = source(2, { name: 'Örnek Haber', country: 'TR', language: 'tr' });
const wire = source(3, { name: 'Sample Wire', country: 'BE' });
const blog = source(4, { name: 'Blog', country: 'TR', language: 'tr', isCurated: false });
const all = [daily, haber, wire, blog];

const respond = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

function mockApi() {
  const fetchMock = jest.fn(async (url: string) => {
    if (url.startsWith(`${apiBaseUrl}/sources`)) return respond({ sources: all });
    const page: FeedPage = { items: [makeArticle(1)], nextCursor: null };
    return respond(page);
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}
const feedUrls = (fetchMock: jest.Mock) =>
  fetchMock.mock.calls.map(([url]) => url as string).filter((url) => url.includes('/feed'));
const saved = async () => parsePrefs(await readStored());
const firstRunText = (region: string) => tr.region.firstRun.replace('{{region}}', region);

describe('detectRegion', () => {
  const locale = (languageCode: string | null, regionCode: string | null = null) => ({
    languageCode,
    regionCode,
  });

  it('suggests the launch region the device names', () => {
    expect(detectRegion([locale('tr', 'TR')])).toBe('TR');
    expect(detectRegion([locale('en', 'US')])).toBe('US');
    expect(detectRegion([locale('de', 'DE')])).toBe('EU');
    expect(detectRegion([locale('en', 'IE')])).toBe('EU');
  });

  it('keeps any other country as its own region', () => {
    expect(detectRegion([locale('ja', 'JP')])).toBe('JP');
    expect(detectRegion([locale('en', 'gb')])).toBe('GB');
  });

  it('falls back to the language, then to the United States', () => {
    expect(detectRegion([locale('tr')])).toBe('TR');
    expect(detectRegion([locale('fr')])).toBe('EU');
    expect(detectRegion([locale('ja')])).toBe('US');
    expect(detectRegion([])).toBe('US');
  });
});

describe('defaultSourceIds', () => {
  it("is the region's curated sources plus the reader's own", () => {
    expect(defaultSourceIds(all, [], 'TR')).toEqual([haber.id]);
    expect(defaultSourceIds(all, [], 'EU')).toEqual([wire.id]);
    expect(defaultSourceIds(all, [blog], 'US')).toEqual([daily.id, blog.id]);
  });

  it('is every source (null) when nothing curated covers the region', () => {
    expect(defaultSourceIds(all, [], 'JP')).toBeNull();
  });

  it("gives Türkiye's sample outlets in demo mode", () => {
    const ids = defaultSourceIds(DEMO_SOURCES, [], 'TR')!;
    expect(DEMO_SOURCES.filter((s) => ids.includes(s.id)).map((s) => s.name)).toEqual([
      'Örnek Haber',
      'Örnek Gazete',
    ]);
    const url = new URL(`https://demo.invalid/feed?sourceIds=${ids.join(',')}&limit=50`);
    const countries = new Set(demoFeedPage(url).items.map((a) => a.country));
    expect([...countries]).toEqual(['TR']);
  });
});

describe('region on a Turkish device', () => {
  it('defaults the feed to Türkiye sources and asks the reader to confirm', async () => {
    const fetchMock = mockApi();
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText('Story 1')).toBeTruthy();
    expect(feedUrls(fetchMock)).toEqual([`${apiBaseUrl}/feed?sourceIds=${haber.id}&limit=20`]);
    expect(screen.getByText(firstRunText('Türkiye'))).toBeTruthy();

    await fireEvent.press(screen.getByRole('button', { name: tr.region.keep }));
    expect(screen.queryByText(firstRunText('Türkiye'))).toBeNull();
    expect((await saved()).region).toBe('TR');
  });

  it('the source picker switches Türkiye sources on and the rest off', async () => {
    mockApi();
    await renderRouter(routes, { initialUrl: '/sources' });
    await screen.findByText('Örnek Haber');

    expect(screen.getByRole('switch', { name: 'Örnek Haber' }).props.value).toBe(true);
    expect(screen.getByRole('switch', { name: 'Sample Daily' }).props.value).toBe(false);
    expect(screen.getByRole('switch', { name: 'Sample Wire' }).props.value).toBe(false);
  });

  it('changing the region in settings moves the default sources with it', async () => {
    const fetchMock = mockApi();
    const view = await renderRouter(routes, { initialUrl: '/' });
    await screen.findByText('Story 1');
    await fireEvent.press(screen.getByRole('button', { name: tr.region.change }));
    expect(view).toHavePathname('/settings');

    expect(screen.getByRole('radio', { name: 'Türkiye' })).toBeChecked();
    await fireEvent.press(screen.getByRole('radio', { name: tr.region.eu }));
    expect(screen.getByRole('radio', { name: tr.region.eu })).toBeChecked();
    expect((await saved()).region).toBe('EU');

    await act(() => router.back());
    expect(await screen.findByText('Story 1')).toBeTruthy();
    expect(feedUrls(fetchMock).at(-1)).toBe(`${apiBaseUrl}/feed?sourceIds=${wire.id}&limit=20`);
    expect(screen.queryByText(firstRunText('Türkiye'))).toBeNull();
  });

  it('says so when the default sources fail, and applies them on retry', async () => {
    const fetchMock = mockApi();
    let sourceFailures = 2; // the query client retries once
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith(`${apiBaseUrl}/sources`) && sourceFailures-- > 0) {
        throw new TypeError('fetch failed');
      }
      return answer(url);
    });
    const notice = tr.feed.defaultsFailed.replace('{{region}}', 'Türkiye');
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText(notice, {}, { timeout: 5000 })).toBeTruthy();
    expect(feedUrls(fetchMock)).toEqual([`${apiBaseUrl}/feed?limit=20`]);

    await fireEvent.press(screen.getByRole('button', { name: tr.feed.retry }));
    await waitFor(() => expect(screen.queryByText(notice)).toBeNull());
    expect(await screen.findByText('Story 1')).toBeTruthy();
    expect(screen.getByText(firstRunText('Türkiye'))).toBeTruthy();
    expect(feedUrls(fetchMock).at(-1)).toBe(`${apiBaseUrl}/feed?sourceIds=${haber.id}&limit=20`);
  });

  it('shows the first-run card while the feed is loading', async () => {
    const fetchMock = mockApi();
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string) =>
      url.includes('/feed') ? new Promise<Response>(() => {}) : answer(url),
    );
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText(firstRunText('Türkiye'))).toBeTruthy();
    expect(screen.getByLabelText(tr.feed.loading)).toBeTruthy();

    await fireEvent.press(screen.getByRole('button', { name: tr.region.keep }));
    expect(screen.queryByText(firstRunText('Türkiye'))).toBeNull();
    expect((await saved()).region).toBe('TR');
  });

  it('shows the first-run card when the feed failed', async () => {
    const fetchMock = mockApi();
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/feed')) throw new TypeError('fetch failed');
      return answer(url);
    });
    const view = await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText(tr.feed.error, {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByText(firstRunText('Türkiye'))).toBeTruthy();

    await fireEvent.press(screen.getByRole('button', { name: tr.region.change }));
    expect(view).toHavePathname('/settings');
  });

  it('shows the first-run card when every source is off, and Keep settles it', async () => {
    await writeStored(serializePrefs({ off: [haber.id], on: [], custom: [] }));
    const fetchMock = mockApi();
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText(tr.feed.noSources)).toBeTruthy();
    expect(screen.getByText(firstRunText('Türkiye'))).toBeTruthy();
    expect(feedUrls(fetchMock)).toEqual([]);

    await fireEvent.press(screen.getByRole('button', { name: tr.region.keep }));
    expect(screen.queryByText(firstRunText('Türkiye'))).toBeNull();
    expect(screen.getByText(tr.feed.noSources)).toBeTruthy();
    expect((await saved()).region).toBe('TR');
  });

  it('from the no-sources screen, Change opens settings and a new region loads its feed', async () => {
    await writeStored(serializePrefs({ off: [haber.id], on: [], custom: [] }));
    const fetchMock = mockApi();
    const view = await renderRouter(routes, { initialUrl: '/' });
    await screen.findByText(tr.feed.noSources);

    await fireEvent.press(screen.getByRole('button', { name: tr.region.change }));
    expect(view).toHavePathname('/settings');
    await fireEvent.press(screen.getByRole('radio', { name: tr.region.eu }));
    expect((await saved()).region).toBe('EU');

    await act(() => router.back());
    expect(await screen.findByText('Story 1')).toBeTruthy();
    expect(feedUrls(fetchMock)).toEqual([`${apiBaseUrl}/feed?sourceIds=${wire.id}&limit=20`]);
  });

  it('disables the default-sources retry and shows a spinner while it runs', async () => {
    const fetchMock = mockApi();
    const answer = fetchMock.getMockImplementation()!;
    let sourceCalls = 0;
    let release: () => void = () => {};
    fetchMock.mockImplementation(async (url: string) => {
      if (!url.startsWith(`${apiBaseUrl}/sources`)) return answer(url);
      sourceCalls += 1;
      if (sourceCalls <= 2) throw new TypeError('fetch failed'); // the query client retries once
      await new Promise<void>((resolve) => (release = resolve));
      return answer(url);
    });
    const notice = tr.feed.defaultsFailed.replace('{{region}}', 'Türkiye');
    await renderRouter(routes, { initialUrl: '/' });
    expect(await screen.findByText(notice, {}, { timeout: 5000 })).toBeTruthy();
    const retry = () => screen.getByRole('button', { name: tr.feed.retry });
    expect(retry()).not.toBeDisabled();
    expect(screen.queryByLabelText(tr.feed.loading)).toBeNull();

    await fireEvent.press(retry());
    await waitFor(() => expect(retry()).toBeDisabled());
    expect(screen.getByLabelText(tr.feed.loading)).toBeTruthy();
    await fireEvent.press(retry());
    expect(sourceCalls).toBe(3);

    await act(async () => release());
    await waitFor(() => expect(screen.queryByText(notice)).toBeNull());
  });

  it('drops switched-on and switched-off sources a region change makes redundant', async () => {
    // A US reader switched the US outlet off and the Turkish one on.
    await writeStored(
      serializePrefs({ off: [daily.id], on: [haber.id], custom: [], region: 'US' }),
    );
    mockApi();
    await renderRouter(routes, { initialUrl: '/' });
    await screen.findByText('Story 1');
    expect(await saved()).toEqual({ off: [daily.id], on: [haber.id], custom: [], region: 'US' });

    await act(() => router.push('/settings'));
    await fireEvent.press(screen.getByRole('radio', { name: 'Türkiye' }));
    // A sync check: an async waitFor callback lets the router update outside act().
    expect(screen.getByRole('radio', { name: 'Türkiye' })).toBeChecked();
    expect(await saved()).toEqual({ off: [], on: [], custom: [], region: 'TR' });

    await act(() => router.push('/sources'));
    expect(await screen.findByText(tr.sources.predefinedOn)).toBeTruthy();
  });

  it('takes any other country by code', async () => {
    mockApi();
    await renderRouter(routes, { initialUrl: '/settings' });

    await fireEvent.press(await screen.findByRole('radio', { name: tr.region.other }));
    await fireEvent.changeText(screen.getByLabelText(tr.region.countryLabel), 'j');
    expect((await saved()).region).toBeUndefined();
    await fireEvent.changeText(screen.getByLabelText(tr.region.countryLabel), 'jp');
    expect((await saved()).region).toBe('JP');
    expect(screen.getByText('Japonya')).toBeTruthy();
  });

  it('reads a saved region back, and ignores a damaged one', () => {
    expect(parsePrefs('{"selectedIds":null,"custom":[],"region":"EU"}').region).toBe('EU');
    expect(parsePrefs('{"selectedIds":null,"custom":[],"region":"eu"}').region).toBeUndefined();
  });
});
