// Usage events (#920): asked once after the first-run intro, never sent without a yes, and
// switched off (with the id erased) from Settings.
import { act, fireEvent, screen } from '@testing-library/react-native';
import { USAGE_EVENTS } from '@unbiased/shared';
import { renderRouter } from 'expo-router/testing-library';
import { Appearance, StyleSheet } from 'react-native';

import TabsLayout from '@/app/(tabs)/_layout';
import FeedScreen from '@/app/(tabs)/index';
import SettingsScreen from '@/app/(tabs)/settings';
import RootLayout from '@/app/_layout';
import { resources, setLocale } from '@/i18n';
import { fakeAuth } from '@/test-utils/fakeAuth';
import { mockFeedPages } from '@/test-utils/mockFeed';
import { themes } from '@/theme/tokens';
import type * as UsageEvents from '@/usage/events';
import {
  isNewAccount,
  resetUsageEvents,
  sendUsageEvent,
  setUsageConsent,
  SIGN_UP_WINDOW_MS,
  usageConsent,
} from '@/usage/events';
import * as usageStorage from '@/usage/storage';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US' }],
}));

const { setStoredUsageForTests } = jest.requireMock<{
  setStoredUsageForTests(text: string | null): void;
}>('@/usage/storage');
const { setSeenForTests } = jest.requireMock<{ setSeenForTests(seen: boolean): void }>(
  '@/intro/storage',
);

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': FeedScreen,
  '(tabs)/settings': SettingsScreen,
};

const en = resources.en.usageEvents;
const tr = resources.tr.usageEvents;
const ok = () => ({ ok: true, status: 204 }) as Response;
const fakeFetch = () => jest.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => ok());
const press = (el: Parameters<typeof fireEvent.press>[0]) => act(async () => fireEvent.press(el));
const usageCalls = (fetchMock: jest.Mock) =>
  fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/usage-events'));

afterEach(() => setLocale('en'));

describe('sendUsageEvent', () => {
  it('sends nothing before the question is answered', async () => {
    setStoredUsageForTests(null);
    const fetchFn = fakeFetch();
    for (const event of USAGE_EVENTS) await sendUsageEvent(event, 'https://api.test', fetchFn);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(await usageConsent()).toBe('unasked');
  });

  it('sends nothing after "No"', async () => {
    await setUsageConsent(false);
    const fetchFn = fakeFetch();
    for (const event of USAGE_EVENTS) await sendUsageEvent(event, 'https://api.test', fetchFn);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('after "Yes", posts only the event and the install id, once per event and day', async () => {
    await setUsageConsent(true);
    const fetchFn = fakeFetch();
    let now = new Date('2026-12-28T10:00:00Z');
    const send = () => sendUsageEvent('feed_open', 'https://api.test', fetchFn, () => now);

    await send();
    await send();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('https://api.test/usage-events');
    expect(init?.method).toBe('POST');
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['event', 'installId']);
    expect(body.event).toBe('feed_open');
    expect(body.installId).toMatch(/^[0-9a-f-]{36}$/);

    now = new Date('2026-12-29T00:01:00Z');
    await send();
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('stops sending and erases the id once turned off', async () => {
    await setUsageConsent(true);
    await setUsageConsent(false);
    const stored = await usageStorage.readStoredUsage();
    expect(stored).not.toContain('id');
    const fetchFn = fakeFetch();
    await sendUsageEvent('snippet_scored', 'https://api.test', fetchFn);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('turning it back on makes a new id', async () => {
    const ids: unknown[] = [];
    for (let i = 0; i < 2; i++) {
      await setUsageConsent(true);
      const fetchFn = fakeFetch();
      resetUsageEvents();
      await sendUsageEvent('feed_open', 'https://api.test', fetchFn);
      ids.push(
        (JSON.parse(String(fetchFn.mock.calls[0]![1]?.body)) as { installId: string }).installId,
      );
      await setUsageConsent(false);
    }
    expect(ids[0]).not.toBe(ids[1]);
  });

  it('sends nothing in demo mode', async () => {
    await setUsageConsent(true);
    const fetchFn = fakeFetch();
    await jest.isolateModulesAsync(async () => {
      jest.doMock('@/api/client', () => ({ demoMode: true, apiBaseUrl: 'https://api.test' }));
      const demo = jest.requireActual<typeof UsageEvents>('@/usage/events');
      await demo.sendUsageEvent('feed_open', 'https://api.test', fetchFn);
      expect(await demo.shouldAskUsageConsent()).toBe(false);
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('counts a sign-in as a sign-up only for an account made moments ago', () => {
    const now = Date.parse('2026-12-28T10:00:00Z');
    expect(isNewAccount(new Date(now - 60_000), now)).toBe(true);
    expect(isNewAccount(new Date(now - SIGN_UP_WINDOW_MS - 1), now)).toBe(false);
    expect(isNewAccount(undefined, now)).toBe(false);
  });
});

describe('usage events question', () => {
  beforeEach(() => setStoredUsageForTests(null));

  it('asks after the first-run intro, not on top of it, and only once', async () => {
    setSeenForTests(false);
    const fetchMock = mockFeedPages({ items: [], nextCursor: null });
    await renderRouter(routes, { initialUrl: '/' });

    await press(await screen.findByRole('button', { name: resources.en.intro.skip }));
    expect(screen.queryByText(resources.en.intro.pages.axes.title)).toBeNull();
    expect(await screen.findByText(en.question)).toBeTruthy();
    expect(usageCalls(fetchMock)).toHaveLength(0);

    await press(screen.getByRole('button', { name: en.noLabel }));
    expect(screen.queryByText(en.question)).toBeNull();
    expect(await usageConsent()).toBe('no');
    expect(usageCalls(fetchMock)).toHaveLength(0);
  });

  it('does not ask again once answered', async () => {
    for (const answer of [false, true]) {
      await setUsageConsent(answer);
      mockFeedPages({ items: [], nextCursor: null });
      const view = await renderRouter(routes, { initialUrl: '/' });
      expect(await screen.findByText(resources.en.feed.empty)).toBeTruthy();
      await act(async () => {});
      expect(screen.queryByText(en.question)).toBeNull();
      view.unmount();
    }
  });

  it('gives Yes and No the same look and screen-reader labels', async () => {
    mockFeedPages({ items: [], nextCursor: null });
    await renderRouter(routes, { initialUrl: '/' });
    const yes = await screen.findByRole('button', { name: en.yesLabel });
    const no = screen.getByRole('button', { name: en.noLabel });
    expect(yes.props.style).toEqual(no.props.style);
    expect(screen.getByLabelText(en.dialogLabel)).toBeTruthy();
  });

  it('paints the question on the dark background in dark mode', async () => {
    const scheme = jest.spyOn(Appearance, 'getColorScheme').mockReturnValue('dark');
    try {
      mockFeedPages({ items: [], nextCursor: null });
      await renderRouter(routes, { initialUrl: '/' });
      const question = await screen.findByText(en.question);
      const dialog = screen.getByTestId('usage-consent');
      expect(StyleSheet.flatten(dialog.props.style).backgroundColor).toBe(
        themes.dark.colors.background,
      );
      expect(StyleSheet.flatten(question.props.style).color).toBe(themes.dark.colors.text);
    } finally {
      scheme.mockRestore();
    }
  });

  it.each([
    ['yes', 1],
    ['no', 0],
  ] as const)(
    'when the feed loaded before the answer, %s sends feed_open %i time(s)',
    async (answer, count) => {
      resetUsageEvents();
      const fetchMock = mockFeedPages({ items: [], nextCursor: null });
      await renderRouter(routes, { initialUrl: '/' });
      expect(await screen.findByText(resources.en.feed.empty)).toBeTruthy();
      await screen.findByText(en.question);
      await act(async () => {});
      expect(usageCalls(fetchMock)).toHaveLength(0);

      await press(
        screen.getByRole('button', { name: answer === 'yes' ? en.yesLabel : en.noLabel }),
      );
      await act(async () => {});
      // Only the feed open can be sent here: no sign-in, score or limit happens.
      expect(usageCalls(fetchMock)).toHaveLength(count);
    },
  );

  it('has Turkish labels', async () => {
    await setLocale('tr');
    mockFeedPages({ items: [], nextCursor: null });
    await renderRouter(routes, { initialUrl: '/' });
    expect(await screen.findByText(tr.question)).toBeTruthy();
    expect(screen.getByRole('button', { name: tr.yesLabel })).toBeTruthy();
    expect(screen.getByRole('button', { name: tr.noLabel })).toBeTruthy();
    expect(screen.getByLabelText(tr.dialogLabel)).toBeTruthy();
  });

  it('sends events once the reader says yes, and none after the switch is off', async () => {
    const fetchMock = mockFeedPages({ items: [], nextCursor: null });
    await renderRouter(routes, { initialUrl: '/settings' });
    await press(await screen.findByRole('button', { name: en.yesLabel }));
    expect(await usageConsent()).toBe('yes');

    // A sign-up: an account made just now.
    await act(async () => fakeAuth.signIn('new@example.com', 'u-new', new Date()));
    await act(async () => {});
    const signUps = usageCalls(fetchMock);
    expect(signUps).toHaveLength(1);

    const toggle = screen.getByLabelText(en.setting);
    expect(toggle.props.value).toBe(true);
    await act(async () => fireEvent(toggle, 'valueChange', false));
    expect(await usageStorage.readStoredUsage()).not.toContain('id');

    resetUsageEvents();
    await act(async () => fakeAuth.signIn('other@example.com', 'u-other', new Date()));
    await act(async () => {});
    expect(usageCalls(fetchMock)).toHaveLength(1);
  });
});
