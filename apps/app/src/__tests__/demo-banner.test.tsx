import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';

import TabsLayout from '@/app/(tabs)/_layout';
import FeedScreen from '@/app/(tabs)/index';
import RootLayout from '@/app/_layout';
import { resources } from '@/i18n';
import { makeArticle, mockFeedPages } from '@/test-utils/mockFeed';

// Turkish UI, so this also checks the tr strings.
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

  it('disables the feed order controls with a note, as samples have no scores', async () => {
    const tr = resources.tr.filters;
    mockFeedPages({ items: [makeArticle(1)], nextCursor: null });
    // Even a shared link asking for a balanced order shows newest first.
    const view = await renderRouter(routes, { initialUrl: '/?sort=balanced&balance=1%2C2%2C1' });
    await screen.findByText('Story 1');
    expect(screen.queryByLabelText(/Dengeli: Daha çok merkez/)).toBeNull();

    await act(async () => fireEvent.press(screen.getByLabelText(tr.open)));
    expect(screen.getByText(tr.orderUnavailable)).toBeTruthy();
    expect(screen.getByLabelText(tr.newest)).toBeChecked();
    expect(screen.getByLabelText(tr.newest)).toBeDisabled();
    expect(screen.getByLabelText(tr.balanced)).not.toBeChecked();
    expect(screen.getByLabelText(tr.balanced)).toBeDisabled();
    expect(screen.queryByText(tr.balanceTarget)).toBeNull();

    const before = view.getPathnameWithParams();
    await act(async () => fireEvent.press(screen.getByLabelText(tr.balanced)));
    expect(view.getPathnameWithParams()).toBe(before);
  });
});
