import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';
import { Linking } from 'react-native';

import RootLayout from '@/app/_layout';
import PlansScreen from '@/app/plans';
import PrivacyScreen from '@/app/privacy';
import SettingsScreen from '@/app/(tabs)/settings';
import TermsScreen from '@/app/terms';
import { REFUND_PAGES } from '@/components/LegalPage';
import { resources, setLocale, type Locale } from '@/i18n';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US', regionCode: 'US' }],
}));

const routes = {
  _layout: RootLayout,
  settings: SettingsScreen,
  plans: PlansScreen,
  privacy: PrivacyScreen,
  terms: TermsScreen,
};

const respond = (body: unknown, status = 200) =>
  ({
    ok: status < 400,
    status,
    headers: new Headers(),
    json: async () => body,
    text: async () => JSON.stringify(body),
  }) as Response;

/** A server with sign-in on and nobody signed in. */
function mockApi() {
  const fetchMock = jest.fn(async (url: string) => {
    const path = new URL(url, 'http://test.invalid').pathname;
    if (path.endsWith('/auth/providers')) {
      return respond({ emailLink: true, apple: false, google: false });
    }
    if (path.endsWith('/plans')) return respond({ plans: [] });
    return respond({ sources: [], axes: [] });
  });
  global.fetch = fetchMock as unknown as typeof fetch;
}

beforeEach(mockApi);
afterEach(async () => {
  await act(() => setLocale('en'));
});

describe.each(['en', 'tr'] as const)('terms of service (%s)', (locale: Locale) => {
  const strings = resources[locale];

  beforeEach(async () => {
    await act(() => setLocale(locale));
  });

  it('opens without an account, as a draft, with every section', async () => {
    await renderRouter(routes, { initialUrl: '/terms' });

    expect(await screen.findByRole('header', { name: strings.terms.title })).toBeOnTheScreen();
    expect(screen.getByText(strings.privacy.draft)).toBeOnTheScreen();
    for (const section of strings.terms.sections) {
      expect(screen.getByText(section.title)).toBeOnTheScreen();
      expect(screen.getByText(section.body)).toBeOnTheScreen();
    }
  });

  it('links to the Apple and Google refund pages and to the privacy policy', async () => {
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    await renderRouter(routes, { initialUrl: '/terms' });

    await fireEvent.press(await screen.findByRole('link', { name: strings.terms.appleRefunds }));
    await fireEvent.press(screen.getByRole('link', { name: strings.terms.googleRefunds }));
    expect(open.mock.calls).toEqual([[REFUND_PAGES.apple], [REFUND_PAGES.google]]);

    await fireEvent.press(screen.getByRole('link', { name: strings.privacy.link }));
    expect(await screen.findByText(strings.privacy.policy[0]!.title)).toBeOnTheScreen();
    open.mockRestore();
  });

  it('is linked from Settings', async () => {
    await renderRouter(routes, { initialUrl: '/settings' });

    await fireEvent.press(await screen.findByRole('link', { name: strings.terms.link }));

    expect(await screen.findByText(strings.terms.sections[0]!.title)).toBeOnTheScreen();
  });

  it('is linked once from the plans screen in a build without a store key', async () => {
    await renderRouter(routes, { initialUrl: '/plans' });

    expect(await screen.findByText(strings.plans.termsIntro, { exact: false })).toBeOnTheScreen();
    expect(screen.getByText(strings.plans.notForSale)).toBeOnTheScreen();
    expect(screen.getAllByRole('link', { name: strings.plans.termsLink })).toHaveLength(1);
    await fireEvent.press(screen.getByRole('link', { name: strings.plans.termsLink }));

    expect(await screen.findByText(strings.terms.sections[0]!.title)).toBeOnTheScreen();
  });

  it('names no price and uses the privacy policy’s placeholders', () => {
    const text = strings.terms.sections.map((s) => s.body).join('\n');
    expect(text).not.toMatch(/[$€£₺]|\b(USD|EUR|TRY|TL)\b/);
    const placeholders = (s: string) => new Set(s.match(/\[[^\]]+\]/g));
    const policy = placeholders(strings.privacy.policy.map((s) => s.body).join('\n'));
    expect([...placeholders(text)].every((p) => policy.has(p))).toBe(true);
    expect(placeholders(text).size).toBeGreaterThan(0);
  });
});

it('has the same sections in every language', () => {
  const ids = (locale: Locale) => resources[locale].terms.sections.map((s) => s.id);
  expect(ids('tr')).toEqual(ids('en'));
  expect(ids('en')).toEqual(
    expect.arrayContaining(['scores', 'subscriptions', 'refunds', 'changes', 'contact']),
  );
});
