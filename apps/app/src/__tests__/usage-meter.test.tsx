import type { PlanUsage } from '@unbiased/shared';
import { act, renderRouter, screen } from 'expo-router/testing-library';

import RootLayout from '@/app/_layout';
import SettingsScreen from '@/app/(tabs)/settings';
import { resources, setLocale } from '@/i18n';
import { fakeAuth } from '@/test-utils/fakeAuth';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US', regionCode: 'US' }],
}));

const routes = { _layout: RootLayout, settings: SettingsScreen };
const { en, tr } = resources;

const respond = (body: unknown, status = 200) =>
  ({
    ok: status < 400,
    status,
    headers: new Headers(),
    json: async () => body,
    text: async () => JSON.stringify(body),
  }) as Response;

const usage = (words: number, own: number, ownLimit = 5): PlanUsage => ({
  plan: { id: 'gold', snippetWordsPerMonth: 20_000, customSources: ownLimit, allSources: true },
  snippetWords: { used: words, limit: 20_000, resetsAt: '2027-01-01T00:00:00.000Z' },
  customSources: { used: own, limit: ownLimit },
  storeSubscription: false,
});

/** A server with sign-in on whose GET /me/usage answers `answer`. */
function mockApi(answer: PlanUsage) {
  const fetchMock = jest.fn(async (url: string) => {
    const path = new URL(url, 'http://test.invalid').pathname;
    if (path.endsWith('/auth/providers')) {
      return respond({ emailLink: true, apple: false, google: false });
    }
    if (path.endsWith('/me/usage')) return respond(answer);
    if (path.endsWith('/me/settings')) return respond({ sources: null, axes: null });
    return respond({ sources: [], axes: [] });
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

afterEach(async () => {
  await act(() => setLocale('en'));
});

describe('usage meter in settings', () => {
  it('shows the API totals, the reset date and accessible bars', async () => {
    fakeAuth.signIn('ayse@example.org');
    mockApi(usage(1234, 2));
    await renderRouter(routes, { initialUrl: '/settings' });

    expect(await screen.findByRole('header', { name: en.usage.title })).toBeTruthy();
    expect(screen.getByText('Gold plan')).toBeTruthy();
    const words = screen.getByRole('progressbar', {
      name: 'Words scored this month: 1,234 of 20,000',
    });
    expect(words.props.accessibilityValue).toEqual({ min: 0, max: 20_000, now: 1234 });
    expect(screen.getByText('Words reset on January 1.')).toBeTruthy();
    const own = screen.getByRole('progressbar', { name: 'Your own sources: 2 of 5' });
    expect(own.props.accessibilityValue).toEqual({ min: 0, max: 5, now: 2 });
    expect(screen.queryByText(en.usage.ownFull)).toBeNull();
  });

  it('says when the words and the own sources are used up, in Turkish', async () => {
    await act(() => setLocale('tr'));
    fakeAuth.signIn('ayse@example.org');
    // `used` can be over the limit after a move to a smaller plan.
    mockApi(usage(20_000, 6));
    await renderRouter(routes, { initialUrl: '/settings' });

    expect(await screen.findByRole('header', { name: tr.usage.title })).toBeTruthy();
    expect(screen.getByText('Altın plan')).toBeTruthy();
    expect(screen.getByText(/^Bu ayki kelimelerinizin tamamını kullandınız\. /)).toBeTruthy();
    expect(screen.getByText('Kelimeler 1 Ocak günü yenilenir.', { exact: false })).toBeTruthy();
    const own = screen.getByRole('progressbar', { name: 'Kendi kaynaklarınız: 5 kaynaktan 6' });
    expect(own.props.accessibilityValue).toEqual({ min: 0, max: 5, now: 5 });
    expect(screen.getByText(tr.usage.ownFull)).toBeTruthy();
  });

  it('says when the plan has no own sources, without a bar for them', async () => {
    fakeAuth.signIn('ayse@example.org');
    mockApi(usage(0, 0, 0));
    await renderRouter(routes, { initialUrl: '/settings' });

    expect(await screen.findByText(en.usage.ownNotInPlan)).toBeTruthy();
    expect(screen.getAllByRole('progressbar')).toHaveLength(1);
  });

  it('is hidden for a signed-out reader', async () => {
    const fetchMock = mockApi(usage(0, 0));
    await renderRouter(routes, { initialUrl: '/settings' });

    expect(await screen.findByText(en.auth.anonymous)).toBeTruthy();
    expect(screen.queryByTestId('usage-meter')).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/me/usage'))).toBe(false);
  });
});
