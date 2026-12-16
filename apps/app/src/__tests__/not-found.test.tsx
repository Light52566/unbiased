import { fireEvent, renderRouter, screen } from 'expo-router/testing-library';
import { Appearance, StyleSheet } from 'react-native';

import NotFoundScreen from '@/app/+not-found';
import TabsLayout from '@/app/(tabs)/_layout';
import EventsScreen from '@/app/(tabs)/events';
import FeedScreen from '@/app/(tabs)/index';
import SavedScreen from '@/app/(tabs)/saved';
import ScoreScreen from '@/app/(tabs)/score';
import RootLayout from '@/app/_layout';
import { resources } from '@/i18n';
import { themes, type ColorScheme } from '@/theme/tokens';
import { mockFeedPages } from '@/test-utils/mockFeed';

// A Turkish reader: the page must not fall back to Expo Router's English one.
jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'tr', languageTag: 'tr-TR', regionCode: 'TR' }],
}));

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': FeedScreen,
  '(tabs)/events': EventsScreen,
  '(tabs)/score': ScoreScreen,
  '(tabs)/saved': SavedScreen,
  '+not-found': NotFoundScreen,
};
const tr = resources.tr;
const en = resources.en;

beforeEach(() => mockFeedPages({ items: [], nextCursor: null }));
afterEach(() => jest.restoreAllMocks());

describe.each<ColorScheme>(['light', 'dark'])('not-found screen in %s mode', (scheme) => {
  const { colors } = themes[scheme];

  beforeEach(() => {
    jest.spyOn(Appearance, 'getColorScheme').mockReturnValue(scheme);
  });

  it('renders in Turkish with the theme colours', async () => {
    await renderRouter(routes, { initialUrl: '/nope' });

    const title = await screen.findByText(tr.notFound.title);
    expect(screen.getByText(tr.notFound.message)).toBeTruthy();
    expect(screen.queryByText(en.notFound.title)).toBeNull();
    expect(screen.queryByText(/Unmatched Route/)).toBeNull();

    expect(StyleSheet.flatten(screen.getByTestId('not-found').props.style).backgroundColor).toBe(
      colors.background,
    );
    expect(StyleSheet.flatten(title.props.style).color).toBe(colors.text);
  });
});

it('links back to the Feed', async () => {
  const view = await renderRouter(routes, { initialUrl: '/nope' });

  const goToFeed = tr.nav.goTo.replace('{{screen}}', tr.tabs.feed);
  await fireEvent.press(await screen.findByText(goToFeed));

  expect(await screen.findByText(tr.feed.empty)).toBeTruthy();
  expect(view).toHavePathname('/');
});
