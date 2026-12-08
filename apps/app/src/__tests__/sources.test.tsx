import type { FeedPage, Source } from '@unbiased/shared';
import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';

import { apiBaseUrl } from '@/api/client';
import TabsLayout from '@/app/(tabs)/_layout';
import FeedScreen from '@/app/(tabs)/index';
import RootLayout from '@/app/_layout';
import SourcesScreen from '@/app/sources';
import { resources } from '@/i18n';
import type { SourcePrefs } from '@/sources/prefs';
import { readStored, writeStored } from '@/sources/storage';
import { makeArticle } from '@/test-utils/mockFeed';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US', regionCode: 'US' }],
}));

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': FeedScreen,
  sources: SourcesScreen,
};
const en = resources.en;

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
const stranger = source(4, { name: 'Someone Else', isCurated: false });
const added = source(5, { name: 'Yeni Gazete', country: 'TR', language: 'tr', isCurated: false });

const respond = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as Response;

/** A fake API: GET /sources, POST /sources (answers `postAnswer`) and GET /feed. */
function mockApi(postAnswer: { status: number; body: unknown } = { status: 201, body: added }) {
  const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith(`${apiBaseUrl}/sources`)) {
      if (init?.method === 'POST') return respond(postAnswer.body, postAnswer.status);
      return respond({ sources: [daily, haber, wire, stranger] });
    }
    const page: FeedPage = { items: [makeArticle(1)], nextCursor: null };
    return respond(page);
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}
/** What the app saved on the (in-memory) device, and a way to pre-seed it. */
const saved = async () => parsePrefsOrNull(await readStored());
const parsePrefsOrNull = (text: string | null) =>
  text === null ? null : (JSON.parse(text) as SourcePrefs);
const save = (prefs: SourcePrefs) => writeStored(JSON.stringify(prefs));

const feedUrls = (fetchMock: jest.Mock) =>
  fetchMock.mock.calls.map(([url]) => url as string).filter((url) => url.includes('/feed'));

describe('Source picker', () => {
  it('lists curated sources grouped by country, without other readers’ additions', async () => {
    mockApi();
    await renderRouter(routes, { initialUrl: '/sources' });

    expect(await screen.findByText('Örnek Haber')).toBeTruthy();
    for (const country of ['Belgium', 'Türkiye', 'United States']) {
      expect(screen.getByRole('header', { name: country })).toBeTruthy();
    }
    expect(screen.getByText('Sample Daily')).toBeTruthy();
    expect(screen.queryByText('Someone Else')).toBeNull();
    expect(screen.getByText(en.sources.predefinedOn)).toBeTruthy();
  });

  it('starts with the sources of the device region (US) on, the rest off', async () => {
    mockApi();
    await renderRouter(routes, { initialUrl: '/sources' });
    await screen.findByText('Örnek Haber');

    expect(screen.getByRole('switch', { name: 'Sample Daily' }).props.value).toBe(true);
    expect(screen.getByRole('switch', { name: 'Örnek Haber' }).props.value).toBe(false);
    expect(screen.getByRole('switch', { name: 'Sample Wire' }).props.value).toBe(false);
  });

  it('switching a source on keeps the region defaults on and saves the choice', async () => {
    mockApi();
    await renderRouter(routes, { initialUrl: '/sources' });
    await screen.findByText('Örnek Haber');

    await fireEvent(screen.getByRole('switch', { name: 'Örnek Haber' }), 'valueChange', true);
    expect(screen.getByRole('switch', { name: 'Örnek Haber' }).props.value).toBe(true);
    expect(screen.getByRole('switch', { name: 'Sample Daily' }).props.value).toBe(true);
    expect(screen.getByText(en.sources.custom.replace('{{count}}', '2'))).toBeTruthy();
    expect((await saved())?.selectedIds).toEqual([daily.id, haber.id]);
  });

  it('keeps the switches off-limits until the saved choice has loaded', async () => {
    await save({ selectedIds: [haber.id], custom: [] });
    let finishRead!: () => void;
    const stored = await readStored();
    jest
      .mocked(readStored)
      .mockImplementationOnce(() => new Promise((resolve) => (finishRead = () => resolve(stored))));
    mockApi();
    await renderRouter(routes, { initialUrl: '/sources' });
    await screen.findByText('Örnek Haber');

    expect(screen.getByRole('switch', { name: 'Örnek Haber' }).props.disabled).toBe(true);

    await act(async () => finishRead());
    const haberSwitch = screen.getByRole('switch', { name: 'Örnek Haber' });
    expect(haberSwitch.props.disabled).toBe(false);
    expect(haberSwitch.props.value).toBe(true);
    expect(screen.getByRole('switch', { name: 'Sample Daily' }).props.value).toBe(false);
  });

  it('when GET /sources fails, keeps the saved choice and offers a retry', async () => {
    await save({ selectedIds: null, custom: [added] });
    const fetchMock = mockApi();
    let sourcesDown = true;
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith(`${apiBaseUrl}/sources`) && sourcesDown) {
        throw new TypeError('fetch failed');
      }
      return answer(url, init);
    });
    await renderRouter(routes, { initialUrl: '/sources' });

    expect(await screen.findByText(en.sources.error, {}, { timeout: 5000 })).toBeTruthy();
    const ownSwitch = screen.getByRole('switch', { name: 'Yeni Gazete' });
    await fireEvent(ownSwitch, 'valueChange', false);
    expect(await saved()).toEqual({ selectedIds: null, custom: [added] });
    expect(ownSwitch.props.disabled).toBe(true);

    sourcesDown = false;
    await fireEvent.press(screen.getByRole('button', { name: en.sources.retry }));
    expect(await screen.findByText('Örnek Haber')).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Yeni Gazete' }).props.disabled).toBe(false);
  });

  it('going back to the predefined list switches everything on again', async () => {
    mockApi();
    await renderRouter(routes, { initialUrl: '/sources' });
    await screen.findByText('Sample Daily');
    await fireEvent(screen.getByRole('switch', { name: 'Sample Daily' }), 'valueChange', false);

    await fireEvent.press(screen.getByRole('button', { name: en.sources.predefined }));
    expect(screen.getByRole('switch', { name: 'Sample Daily' }).props.value).toBe(true);
    expect(screen.getByText(en.sources.predefinedOn)).toBeTruthy();
    expect(await saved()).toEqual({ selectedIds: null, custom: [] });
  });

  it('after a restart the feed asks only for the saved sources', async () => {
    await save({ selectedIds: [wire.id, daily.id], custom: [] });
    const fetchMock = mockApi();
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText('Story 1')).toBeTruthy();
    const sourceIds = [daily.id, wire.id].sort().join('%2C');
    expect(feedUrls(fetchMock)).toEqual([`${apiBaseUrl}/feed?sourceIds=${sourceIds}&limit=20`]);
  });

  it("with no saved choice the feed asks for the device region's curated sources", async () => {
    const fetchMock = mockApi();
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText('Story 1')).toBeTruthy();
    expect(feedUrls(fetchMock)).toEqual([`${apiBaseUrl}/feed?sourceIds=${daily.id}&limit=20`]);
  });

  it('adds a source by URL with POST /sources and switches it on', async () => {
    const fetchMock = mockApi();
    await renderRouter(routes, { initialUrl: '/sources' });
    await screen.findByText('Sample Daily');
    await fireEvent(screen.getByRole('switch', { name: 'Sample Daily' }), 'valueChange', false);

    await fireEvent.changeText(
      screen.getByLabelText(en.sources.urlLabel),
      ' https://yenigazete.com.tr ',
    );
    await fireEvent.changeText(screen.getByLabelText(en.sources.countryLabel), 'tr');
    await fireEvent.changeText(screen.getByLabelText(en.sources.languageLabel), 'tr');
    await act(async () => {
      await fireEvent.press(screen.getByRole('button', { name: en.sources.add }));
    });

    expect(await screen.findByText('Yeni Gazete')).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Yeni Gazete' }).props.value).toBe(true);
    expect(screen.getByText(en.sources.addedByYou, { exact: false })).toBeTruthy();
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!;
    expect(JSON.parse(String(post[1]!.body))).toEqual({
      url: 'https://yenigazete.com.tr',
      country: 'TR',
      language: 'tr',
    });
  });

  it('explains why a URL was rejected', async () => {
    mockApi({ status: 422, body: { error: 'no_feed', message: 'No feed' } });
    await renderRouter(routes, { initialUrl: '/sources' });
    await screen.findByText('Sample Daily');

    await fireEvent.changeText(screen.getByLabelText(en.sources.urlLabel), 'https://example.org');
    await act(async () => {
      await fireEvent.press(screen.getByRole('button', { name: en.sources.add }));
    });
    expect(await screen.findByText(en.sources.noFeed)).toBeTruthy();
  });

  it('checks the country code before calling the API', async () => {
    const fetchMock = mockApi();
    await renderRouter(routes, { initialUrl: '/sources' });
    await screen.findByText('Sample Daily');

    await fireEvent.changeText(screen.getByLabelText(en.sources.urlLabel), 'https://example.org');
    await fireEvent.changeText(screen.getByLabelText(en.sources.countryLabel), 'X');
    await fireEvent.press(screen.getByRole('button', { name: en.sources.add }));

    expect(screen.getByText(en.sources.invalidCountry)).toBeTruthy();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it('with every source off, the feed says so instead of loading', async () => {
    await save({ selectedIds: [], custom: [] });
    const fetchMock = mockApi();
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText(en.feed.noSources)).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: en.feed.chooseSources }));
    expect(await screen.findByText('Sample Daily')).toBeTruthy();
    expect(feedUrls(fetchMock)).toEqual([]);
  });
});
