import { act, fireEvent, renderRouter, screen, waitFor } from 'expo-router/testing-library';

import { Text } from 'react-native';

import { DEMO_AXES } from '@/api/demo';
import type { AuthMethods } from '@unbiased/shared';

import TabsLayout from '@/app/(tabs)/_layout';
import RootLayout from '@/app/_layout';
import AuthCallbackScreen from '@/app/auth-callback';
import SettingsScreen from '@/app/(tabs)/settings';
import SignInScreen from '@/app/sign-in';
import { resolveAuthBaseUrl } from '@/auth/urls';
import { resources } from '@/i18n';
import { fakeAuth } from '@/test-utils/fakeAuth';

// A Turkish reader, so every screen must come out in Turkish.
jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'tr', languageTag: 'tr-TR', regionCode: 'TR' }],
}));

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/settings': SettingsScreen,
  'sign-in': SignInScreen,
  'auth-callback': AuthCallbackScreen,
};
/** The real screens plus a stand-in feed, to follow the way out of a screen opened by a link. */
const routesWithFeed = {
  ...routes,
  '(tabs)/index': () => <Text>feed</Text>,
};
const tr = resources.tr.auth;
const EMAIL = 'okur@example.org';
const signedInAs = tr.signedInAs.replace('{{email}}', EMAIL);

const respond = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as Response;

/** The API: GET /auth/providers answers `methods` (or fails), the rest answers empty. */
function mockApi(methods: AuthMethods | Error) {
  global.fetch = jest.fn(async (url: string) => {
    const path = new URL(url, 'http://test.invalid').pathname;
    if (path.endsWith('/auth/providers')) {
      return methods instanceof Error ? respond({}, 503) : respond(methods);
    }
    if (path.endsWith('/axes')) return respond({ axes: DEMO_AXES });
    return respond({ sources: [] });
  }) as unknown as typeof fetch;
}

const ALL: AuthMethods = { emailLink: true, apple: true, google: true };
const EMAIL_ONLY: AuthMethods = { emailLink: true, apple: false, google: false };

describe('resolveAuthBaseUrl', () => {
  it('keeps an absolute API URL and resolves the web build’s relative one', () => {
    expect(resolveAuthBaseUrl('https://example.org/api/', undefined)).toBe(
      'https://example.org/api/auth',
    );
    expect(resolveAuthBaseUrl('/api', 'https://unbiased.test')).toBe(
      'https://unbiased.test/api/auth',
    );
  });
});

describe('sign-in screen', () => {
  it('shows only the email link when the server has only that on', async () => {
    mockApi(EMAIL_ONLY);
    await renderRouter(routes, { initialUrl: '/sign-in' });
    expect(await screen.findByText(tr.sendLink)).toBeOnTheScreen();
    expect(screen.queryByText(tr.apple)).toBeNull();
    expect(screen.queryByText(tr.google)).toBeNull();
  });

  it('shows Apple and Google when the server reports them', async () => {
    mockApi(ALL);
    await renderRouter(routes, { initialUrl: '/sign-in' });
    await fireEvent.press(await screen.findByText(tr.google));
    expect(fakeAuth.social).toHaveBeenCalledWith({
      provider: 'google',
      callbackURL: '/auth-callback',
    });
    expect(screen.getByText(tr.apple)).toBeOnTheScreen();
  });

  it('says sign-in is unavailable when the server has no method on', async () => {
    mockApi({ emailLink: false, apple: false, google: false });
    await renderRouter(routes, { initialUrl: '/sign-in' });
    expect(await screen.findByText(tr.unavailable)).toBeOnTheScreen();
    expect(screen.queryByText(tr.sendLink)).toBeNull();
  });

  it('offers a retry when the options fail to load', async () => {
    mockApi(new Error('down'));
    await renderRouter(routes, { initialUrl: '/sign-in' });
    expect(await screen.findByText(tr.loadError, {}, { timeout: 5000 })).toBeOnTheScreen();
    mockApi(EMAIL_ONLY);
    await fireEvent.press(screen.getByText(tr.retry));
    expect(await screen.findByText(tr.sendLink)).toBeOnTheScreen();
  });

  it('refuses an invalid address without calling the server', async () => {
    mockApi(EMAIL_ONLY);
    await renderRouter(routes, { initialUrl: '/sign-in' });
    await fireEvent.changeText(await screen.findByLabelText(tr.email), 'not-an-email');
    await fireEvent.press(screen.getByText(tr.sendLink));
    expect(await screen.findByText(tr.invalidEmail)).toBeOnTheScreen();
    expect(fakeAuth.magicLink).not.toHaveBeenCalled();
  });

  it('sends the email link and says to check the inbox', async () => {
    mockApi(EMAIL_ONLY);
    await renderRouter(routes, { initialUrl: '/sign-in' });
    await fireEvent.changeText(await screen.findByLabelText(tr.email), ` ${EMAIL} `);
    await fireEvent.press(screen.getByText(tr.sendLink));
    expect(await screen.findByText(tr.sent.replace('{{email}}', EMAIL))).toBeOnTheScreen();
    expect(fakeAuth.magicLink).toHaveBeenCalledWith({
      email: EMAIL,
      callbackURL: '/auth-callback',
    });
    await fireEvent.press(screen.getByText(tr.otherEmail));
    expect(await screen.findByText(tr.sendLink)).toBeOnTheScreen();
  });

  it('shows an error when the link cannot be sent', async () => {
    fakeAuth.magicLink.mockResolvedValueOnce({ data: null, error: { status: 500 } } as never);
    mockApi(EMAIL_ONLY);
    await renderRouter(routes, { initialUrl: '/sign-in' });
    await fireEvent.changeText(await screen.findByLabelText(tr.email), EMAIL);
    await fireEvent.press(screen.getByText(tr.sendLink));
    expect(await screen.findByText(tr.sendError)).toBeOnTheScreen();
  });

  it('shows the signed-in reader instead of the form', async () => {
    mockApi(ALL);
    fakeAuth.signIn(EMAIL);
    await renderRouter(routes, { initialUrl: '/sign-in' });
    expect(await screen.findByText(signedInAs)).toBeOnTheScreen();
    expect(screen.queryByText(tr.sendLink)).toBeNull();
  });
});

describe('auth callback', () => {
  it('stores the session cookie from the app link and opens settings', async () => {
    mockApi(EMAIL_ONLY);
    await renderRouter(routes, {
      initialUrl: '/auth-callback?cookie=better-auth.session_token%3Dabc',
    });
    await waitFor(() =>
      expect(fakeAuth.storeSessionCookie).toHaveBeenCalledWith('better-auth.session_token=abc'),
    );
    expect(await screen.findByText(tr.account)).toBeOnTheScreen();
  });

  it('opens settings with the tab bar, so the feed is one tap away', async () => {
    mockApi(EMAIL_ONLY);
    await renderRouter(routesWithFeed, { initialUrl: '/auth-callback?cookie=a%3Db' });
    expect(await screen.findByText(tr.account)).toBeOnTheScreen();
    await fireEvent.press(screen.getByLabelText(new RegExp(`^${resources.tr.tabs.feed}, `)));
    expect(await screen.findByText('feed')).toBeOnTheScreen();
    expect(screen).toHavePathname('/');
  });

  it('leaves a way to the feed from sign-in after a bad link', async () => {
    mockApi(EMAIL_ONLY);
    await renderRouter(routesWithFeed, { initialUrl: '/auth-callback?error=INVALID_TOKEN' });
    await fireEvent.press(await screen.findByText(tr.backToSignIn));
    await fireEvent.press(await screen.findByTestId('header-home-back'));
    expect(await screen.findByText('feed')).toBeOnTheScreen();
  });

  it('goes back to the open tabs after signing in, not to a second set', async () => {
    mockApi(EMAIL_ONLY);
    await renderRouter(routesWithFeed, { initialUrl: '/settings' });
    await fireEvent.press(await screen.findByText(tr.signIn));
    await screen.findByText(tr.sendLink);
    await act(async () => fakeAuth.signIn(EMAIL));
    await fireEvent.press(await screen.findByText(tr.continue));
    expect(await screen.findByText(signedInAs)).toBeOnTheScreen();
    expect(screen).toHavePathname('/settings');
    expect(screen.getAllByTestId('top-bar', { includeHiddenElements: true })).toHaveLength(1);
  });

  it('explains a bad or expired link and leads back to sign-in', async () => {
    mockApi(EMAIL_ONLY);
    await renderRouter(routes, { initialUrl: '/auth-callback?error=INVALID_TOKEN' });
    expect(await screen.findByText(tr.callbackError)).toBeOnTheScreen();
    expect(fakeAuth.storeSessionCookie).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByText(tr.backToSignIn));
    expect(await screen.findByText(tr.sendLink)).toBeOnTheScreen();
  });
});

describe('account settings', () => {
  it('lets an anonymous reader go to sign-in', async () => {
    mockApi(EMAIL_ONLY);
    await renderRouter(routes, { initialUrl: '/settings' });
    expect(await screen.findByText(tr.anonymous)).toBeOnTheScreen();
    await fireEvent.press(screen.getByText(tr.signIn));
    expect(await screen.findByText(tr.sendLink)).toBeOnTheScreen();
  });

  it('shows the signed-in reader, and signing out clears the session', async () => {
    mockApi(EMAIL_ONLY);
    fakeAuth.signIn(EMAIL);
    await renderRouter(routes, { initialUrl: '/settings' });
    expect(await screen.findByText(signedInAs)).toBeOnTheScreen();
    await fireEvent.press(screen.getByText(tr.signOut));
    expect(fakeAuth.signOut).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(tr.signIn)).toBeOnTheScreen();
    expect(screen.queryByText(signedInAs)).toBeNull();
  });

  it('keeps the reader signed in and says so when sign-out fails', async () => {
    fakeAuth.signOut.mockResolvedValueOnce({ data: null, error: { status: 500 } } as never);
    mockApi(EMAIL_ONLY);
    fakeAuth.signIn(EMAIL);
    await renderRouter(routes, { initialUrl: '/settings' });
    await fireEvent.press(await screen.findByText(tr.signOut));
    expect(await screen.findByText(tr.signOutError)).toBeOnTheScreen();
    expect(screen.getByText(signedInAs)).toBeOnTheScreen();
  });
});
