import type { FeedPage, Source } from '@unbiased/shared';
import { fireEvent, renderRouter, screen } from 'expo-router/testing-library';

import { apiBaseUrl } from '@/api/client';
import TabsLayout from '@/app/(tabs)/_layout';
import FeedScreen from '@/app/(tabs)/index';
import RootLayout from '@/app/_layout';
import { resources } from '@/i18n';
import { parsePrefs, serializePrefs } from '@/sources/prefs';
import { fallbackRegion, noFreeOutlet, type Region } from '@/sources/region';
import { readStored, writeStored } from '@/sources/storage';
import { makeArticle } from '@/test-utils/mockFeed';

// An Italian phone: the device suggests the EU.
jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'it', languageTag: 'it-IT', regionCode: 'IT' }],
}));

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': FeedScreen,
};
const { en, tr } = resources;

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
// As GET /sources answers Free: the Italian outlet is locked, the Belgian one is free.
const corriere = source(1, { name: 'Corriere di Esempio', country: 'IT', language: 'it' });
const wire = source(2, { name: 'Sample Wire', country: 'BE' });
const free = [{ ...corriere, locked: true }, wire];

const respond = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

/** GET /sources gives `sources`; the feed is empty for the Italian outlet alone, else has a story. */
function mockApi(sources: Source[]) {
  const fetchMock = jest.fn(async (url: string) => {
    if (url.startsWith(`${apiBaseUrl}/sources`)) return respond({ sources });
    const page: FeedPage = url.includes(`sourceIds=${corriere.id}&`)
      ? { items: [], nextCursor: null }
      : { items: [makeArticle(1)], nextCursor: null };
    return respond(page);
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}
const fill = (text: string, region: string) => text.replace('{{region}}', region);
const choose = (region: Region) =>
  writeStored(serializePrefs({ off: [], on: [], custom: [], region }));

describe('noFreeOutlet', () => {
  it('is true only when curated outlets cover the region and all are locked', () => {
    expect(noFreeOutlet(free, 'IT')).toBe(true);
    expect(noFreeOutlet(free, 'EU')).toBe(false);
    expect(noFreeOutlet(free, 'BE')).toBe(false);
    // Nothing curated covers Japan, so its feed draws on every outlet.
    expect(noFreeOutlet(free, 'JP')).toBe(false);
    // Gold and Diamond: nothing is locked.
    expect(noFreeOutlet([corriere, wire], 'IT')).toBe(false);
  });
});

describe('fallbackRegion', () => {
  it('prefers the EU for a member state, then the device region, then the United States', () => {
    expect(fallbackRegion(free, 'IT', 'IT')).toBe('EU');
    expect(fallbackRegion(free, 'IT', 'TR')).toBe('EU');
    const onlyUs = [{ ...corriere, locked: true }, { ...wire, locked: true }, source(3)];
    expect(fallbackRegion(onlyUs, 'IT', 'EU')).toBe('US');
    expect(fallbackRegion(onlyUs, 'BE', 'JP')).toBe('JP');
  });

  it('is null when no other region has an outlet in the plan', () => {
    const none = [{ ...source(3), locked: true }];
    expect(fallbackRegion(none, 'US', 'US')).toBeNull();
  });
});

describe('Feed for a country with no free outlet', () => {
  it('explains the empty feed on Free and switches to the EU', async () => {
    await choose('IT');
    const fetchMock = mockApi(free);
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText(fill(en.feed.noFreeOutlet, 'Italy'))).toBeTruthy();
    expect(screen.queryByText(en.feed.empty)).toBeNull();

    await fireEvent.press(
      screen.getByRole('button', { name: fill(en.feed.switchRegion, en.region.eu) }),
    );

    expect(await screen.findByText('Story 1')).toBeTruthy();
    expect(parsePrefs(await readStored()).region).toBe('EU');
    // The EU list takes in the free Belgian outlet.
    const feedUrls = fetchMock.mock.calls
      .map(([url]) => url as string)
      .filter((u) => u.includes('/feed'));
    expect(feedUrls.at(-1)).toContain(wire.id);
  });

  it('has the strings in Turkish', () => {
    expect(tr.feed.noFreeOutlet).toContain('{{region}}');
    expect(tr.feed.switchRegion).toContain('{{region}}');
    expect(tr.feed.noFreeOutlet).not.toBe(en.feed.noFreeOutlet);
  });

  it('keeps the usual empty state on Gold and Diamond', async () => {
    await choose('IT');
    mockApi([corriere, wire]);
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText(en.feed.empty)).toBeTruthy();
    expect(screen.queryByText(fill(en.feed.noFreeOutlet, 'Italy'))).toBeNull();
  });
});
