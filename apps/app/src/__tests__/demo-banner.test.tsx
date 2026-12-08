import { renderRouter, screen } from 'expo-router/testing-library';

import TabsLayout from '@/app/(tabs)/_layout';
import FeedScreen from '@/app/(tabs)/index';
import RootLayout from '@/app/_layout';
import { resources } from '@/i18n';
import { makeArticle, mockFeedPages } from '@/test-utils/mockFeed';

// Turkish UI, so this also checks the banner's tr string.
jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'tr', languageTag: 'tr-TR' }],
}));
jest.mock('@/api/client', () => ({
  ...jest.requireActual<object>('@/api/client'),
  demoMode: true,
}));

const routes = { _layout: RootLayout, '(tabs)/_layout': TabsLayout, '(tabs)/index': FeedScreen };

describe('Feed screen in demo mode', () => {
  it('says the stories are samples', async () => {
    mockFeedPages({ items: [makeArticle(1)], nextCursor: null });
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText(resources.tr.feed.demoBanner)).toBeTruthy();
    expect(screen.getByText('Story 1')).toBeTruthy();
  });
});
