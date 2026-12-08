import { renderRouter, screen } from 'expo-router/testing-library';

import TabsLayout from '@/app/(tabs)/_layout';
import EventsScreen from '@/app/(tabs)/events';
import FeedScreen from '@/app/(tabs)/index';
import SavedScreen from '@/app/(tabs)/saved';
import ScoreScreen from '@/app/(tabs)/score';
import RootLayout from '@/app/_layout';
import { resources } from '@/i18n';
import { mockFeedPages } from '@/test-utils/mockFeed';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US' }],
}));

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': FeedScreen,
  '(tabs)/events': EventsScreen,
  '(tabs)/score': ScoreScreen,
  '(tabs)/saved': SavedScreen,
};

describe('app shell', () => {
  beforeEach(() => mockFeedPages({ items: [], nextCursor: null }));

  it('opens on the Feed tab and shows all four tabs', async () => {
    const view = await renderRouter(routes, { initialUrl: '/' });

    expect(view).toHavePathname('/');
    expect(await screen.findByText(resources.en.feed.empty)).toBeTruthy();
    for (const label of ['Feed', 'Events', 'Score', 'Saved']) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
  });

  it('routes /events to the Events tab', async () => {
    const view = await renderRouter(routes, { initialUrl: '/events' });

    expect(view).toHavePathname('/events');
    expect(await screen.findByText(resources.en.placeholder.events)).toBeTruthy();
  });

  it('has a Turkish string for every English key', () => {
    const keys = (o: object): string[] =>
      Object.entries(o).flatMap(([k, v]) =>
        typeof v === 'object' ? keys(v).map((s) => `${k}.${s}`) : [k],
      );
    expect(keys(resources.tr).sort()).toEqual(keys(resources.en).sort());
  });
});
