import { fireEvent, renderRouter, screen } from 'expo-router/testing-library';
import { Animated, StyleSheet } from 'react-native';

import TabsLayout from '@/app/(tabs)/_layout';
import FeedScreen from '@/app/(tabs)/index';
import SettingsScreen from '@/app/(tabs)/settings';
import RootLayout from '@/app/_layout';
import { resources } from '@/i18n';
import { makeArticle, mockFeedPages } from '@/test-utils/mockFeed';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'tr', languageTag: 'tr-TR' }],
}));

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': FeedScreen,
  '(tabs)/settings': SettingsScreen,
};

const VIEWPORT = 600;
const CONTENT = 5000;

/** Scrolls the feed through the given positions. */
async function scrollThrough(...positions: number[]) {
  for (const y of positions) {
    await fireEvent.scroll(screen.getByTestId('feed-list'), {
      nativeEvent: {
        contentOffset: { x: 0, y },
        contentSize: { width: 390, height: CONTENT },
        layoutMeasurement: { width: 390, height: VIEWPORT },
      },
    });
  }
}

/** Where the bar was last sent. The native driver moves it outside React, so not in the tree. */
const timing = jest.spyOn(Animated, 'timing');
const barHidden = () => {
  const slides = timing.mock.calls.filter(([, config]) => config.duration === 180);
  return slides.at(-1)?.[1].toValue === 1;
};

describe('top bar', () => {
  beforeEach(async () => {
    timing.mockClear();
    mockFeedPages({ items: [makeArticle(1, { title: 'Uzun haber' })], nextCursor: null });
    await renderRouter(routes, { initialUrl: '/' });
    await screen.findByText('Uzun haber');
  });

  it('slides away while scrolling down and returns on the way up', async () => {
    expect(barHidden()).toBe(false);
    await scrollThrough(0, 100, 300);
    expect(barHidden()).toBe(true);
    await scrollThrough(280);
    expect(barHidden()).toBe(false);
  });

  it('ignores small movements', async () => {
    await scrollThrough(0, 100, 300, 295);
    expect(barHidden()).toBe(true);
    await scrollThrough(280, 285);
    expect(barHidden()).toBe(false);
  });

  it('stays hidden when the list bounces at its end', async () => {
    const end = CONTENT - VIEWPORT;
    await scrollThrough(0, end - 100, end, end + 80, end);
    expect(barHidden()).toBe(true);
  });

  it('is shown on the next tab', async () => {
    await scrollThrough(0, 100, 300);
    await fireEvent.press(screen.getByLabelText(new RegExp(`^${resources.tr.settings.title}, `)));
    await screen.findByText(resources.tr.settings.language);
    expect(barHidden()).toBe(false);
  });

  it('leaves room for itself above the stories', () => {
    const list = screen.getByTestId('feed-list');
    const content = StyleSheet.flatten(list.props.contentContainerStyle);
    expect(content.paddingTop).toBeGreaterThan(44);
  });
});
