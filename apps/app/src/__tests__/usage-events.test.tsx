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
  resetUsageEvents,
  sendSignUp,
  sendUsageEvent,
  setUsageConsent,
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

  it('counts a sign-up only for the session the API flagged, once per session (#932)', async () => {
    await setUsageConsent(true);
    resetUsageEvents();
    const fetchFn = fakeFetch();
    let now = new Date('2026-12-28T10:00:00Z');
    const signUp = (session: Parameters<typeof sendSignUp>[0]) =>
      sendSignUp(session, 'https://api.test', fetchFn, () => now);

    await signUp({ id: 's-old' });
    await signUp({ id: 's-old', newAccount: false });
    expect(fetchFn).not.toHaveBeenCalled();

    await signUp({ id: 's-new', newAccount: true });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchFn.mock.calls[0]![1]?.body))).toMatchObject({
      event: 'sign_up',
    });

    // A restart on another day still sees the flag on the same session: not counted again.
    resetUsageEvents();
    now = new Date('2026-12-29T10:00:00Z');
    await signUp({ id: 's-new', newAccount: true });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('keeps a counted sign-up counted after off, on and a later-day restart (#948)', async () => {
    await setUsageConsent(true);
    resetUsageEvents();
    const fetchFn = fakeFetch();
    let now = new Date('2026-12-28T10:00:00Z');
    const signUp = () =>
      sendSignUp({ id: 's-new', newAccount: true }, 'https://api.test', fetchFn, () => now);
    const installId = (call: number) =>
      (JSON.parse(String(fetchFn.mock.calls[call]![1]?.body)) as { installId: string }).installId;

    await signUp();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const firstId = installId(0);

    // "No" still erases the install id.
    await setUsageConsent(false);
    const off = (await usageStorage.readStoredUsage()) ?? '';
    expect(off).not.toContain(firstId);
    expect(JSON.parse(off)).not.toHaveProperty('id');
    await setUsageConsent(true);

    // Restart on a later day: same session, still flagged, new install id.
    resetUsageEvents();
    now = new Date('2026-12-29T10:00:00Z');
    await signUp();
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // Other events still go out, under the new id.
    await sendUsageEvent('feed_open', 'https://api.test', fetchFn, () => now);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(installId(1)).not.toBe(firstId);
  });

  it('keeps a sign-up counted when usage is switched off and on while it is sent (#953)', async () => {
    await setUsageConsent(true);
    resetUsageEvents();
    let now = new Date('2026-12-28T10:00:00Z');
    let toggle = true;
    const fetchFn = jest.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => {
      if (toggle) {
        toggle = false;
        await setUsageConsent(false); // "No" still erases the install id.
        const off = (await usageStorage.readStoredUsage()) ?? '';
        expect(JSON.parse(off)).not.toHaveProperty('id');
        await setUsageConsent(true);
      }
      return ok();
    });
    const signUp = () =>
      sendSignUp({ id: 's-new', newAccount: true }, 'https://api.test', fetchFn, () => now);

    await signUp();
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // Restart on a later day: same session, still flagged, the id made after the switch.
    resetUsageEvents();
    now = new Date('2026-12-29T10:00:00Z');
    await signUp();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('keeps a sign-up counted when usage is switched off while it is sent (#953)', async () => {
    await setUsageConsent(true);
    resetUsageEvents();
    let now = new Date('2026-12-28T10:00:00Z');
    let toggle = true;
    const fetchFn = jest.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => {
      if (toggle) {
        toggle = false;
        await setUsageConsent(false);
      }
      return ok();
    });
    const signUp = () =>
      sendSignUp({ id: 's-new', newAccount: true }, 'https://api.test', fetchFn, () => now);

    await signUp();
    const off = JSON.parse((await usageStorage.readStoredUsage()) ?? '{}') as object;
    expect(off).toEqual({ consent: 'no', signUpSession: 's-new' });

    await setUsageConsent(true);
    resetUsageEvents();
    now = new Date('2026-12-29T10:00:00Z');
    await signUp();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('tries the sign-up again when it could not be sent', async () => {
    await setUsageConsent(true);
    resetUsageEvents();
    const offline = jest.fn(async () => {
      throw new Error('offline');
    });
    await sendSignUp({ id: 's-new', newAccount: true }, 'https://api.test', offline);
    const fetchFn = fakeFetch();
    await sendSignUp({ id: 's-new', newAccount: true }, 'https://api.test', fetchFn);
    expect(fetchFn).toHaveBeenCalledTimes(1);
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

    // A returning sign-in to an account made a minute ago, on another device: not a sign-up.
    await act(async () => fakeAuth.signIn('old@example.com', 'u-old', { sessionId: 's-old' }));
    await act(async () => {});
    expect(usageCalls(fetchMock)).toHaveLength(0);

    // A sign-up: the API flagged this session as the one that created the account.
    await act(async () =>
      fakeAuth.signIn('new@example.com', 'u-new', { newAccount: true, sessionId: 's-new' }),
    );
    await act(async () => {});
    const signUps = usageCalls(fetchMock);
    expect(signUps).toHaveLength(1);

    const toggle = screen.getByLabelText(en.setting);
    expect(toggle.props.value).toBe(true);
    await act(async () => fireEvent(toggle, 'valueChange', false));
    expect(await usageStorage.readStoredUsage()).not.toContain('id');

    resetUsageEvents();
    await act(async () =>
      fakeAuth.signIn('other@example.com', 'u-other', { newAccount: true, sessionId: 's-other' }),
    );
    await act(async () => {});
    expect(usageCalls(fetchMock)).toHaveLength(1);
  });

  it('sends sign_up once when a new account says yes after signing in (#945)', async () => {
    resetUsageEvents();
    const fetchMock = mockFeedPages({ items: [], nextCursor: null });
    await renderRouter(routes, { initialUrl: '/settings' });
    await screen.findByText(en.question);
    await act(async () =>
      fakeAuth.signIn('new@example.com', 'u-new', { newAccount: true, sessionId: 's-late' }),
    );
    await act(async () => {});
    expect(usageCalls(fetchMock)).toHaveLength(0);

    // On Settings no feed, score or limit happens: the only event that can be sent is sign_up.
    await press(screen.getByRole('button', { name: en.yesLabel }));
    await act(async () => {});
    expect(usageCalls(fetchMock)).toHaveLength(1);

    // Off and on again: the session was counted, so not again.
    const toggle = screen.getByLabelText(en.setting);
    await act(async () => fireEvent(toggle, 'valueChange', false));
    await act(async () => fireEvent(screen.getByLabelText(en.setting), 'valueChange', true));
    await act(async () => {});
    expect(usageCalls(fetchMock)).toHaveLength(1);
  });

  it('sends no sign_up when a new account says no after signing in (#945)', async () => {
    resetUsageEvents();
    const fetchMock = mockFeedPages({ items: [], nextCursor: null });
    await renderRouter(routes, { initialUrl: '/settings' });
    await screen.findByText(en.question);
    await act(async () =>
      fakeAuth.signIn('new@example.com', 'u-new', { newAccount: true, sessionId: 's-no' }),
    );
    await press(screen.getByRole('button', { name: en.noLabel }));
    await act(async () => {});
    expect(usageCalls(fetchMock)).toHaveLength(0);
  });
});
