// With no RevenueCat key, or in Expo Go, the app works as before and never loads the SDK's
// native module: here loading it at all fails the test.
import { act, renderRouter, screen } from 'expo-router/testing-library';

import RootLayout from '@/app/_layout';
import PlansScreen from '@/app/plans';
import { resetPurchasesForTests } from '@/purchases/identity';
import { loadPurchases } from '@/purchases/sdk';
import { fakeAuth } from '@/test-utils/fakeAuth';

jest.mock('react-native-purchases', () => {
  throw new Error('react-native-purchases must not be loaded');
});

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US', regionCode: 'US' }],
}));

const respond = (body: unknown) =>
  ({
    ok: true,
    status: 200,
    headers: new Headers(),
    json: async () => body,
    text: async () => JSON.stringify(body),
  }) as Response;

beforeEach(() => {
  resetPurchasesForTests();
  fakeAuth.reset();
  delete process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY;
});

it('loads nothing without a key or in Expo Go', () => {
  expect(loadPurchases({ os: 'ios' })).toBeNull();
  expect(loadPurchases({ os: 'android', androidKey: '' })).toBeNull();
  expect(
    loadPurchases({ os: 'ios', executionEnvironment: 'storeClient', iosKey: 'appl_x' }),
  ).toBeNull();
});

it('shows the plans screen to a signed-in reader as before', async () => {
  global.fetch = jest.fn(async (url: string) => {
    const path = new URL(url, 'http://test.invalid').pathname;
    if (path.endsWith('/auth/providers')) {
      return respond({ emailLink: true, apple: false, google: false });
    }
    if (path.endsWith('/plans')) {
      return respond({
        plans: [
          { id: 'free', snippetWordsPerMonth: 100, customSources: 0, allSources: false },
          { id: 'gold', snippetWordsPerMonth: 1000, customSources: 0, allSources: true },
          { id: 'diamond', snippetWordsPerMonth: 5000, customSources: 5, allSources: true },
        ],
      });
    }
    if (path.endsWith('/me/usage')) {
      return respond({
        plan: { id: 'free', snippetWordsPerMonth: 100, customSources: 0, allSources: false },
        snippetWords: { used: 0, limit: 100, resetsAt: '2027-01-01T00:00:00Z' },
        customSources: { used: 0, limit: 0 },
      });
    }
    return respond({ sources: [], axes: [] });
  }) as unknown as typeof fetch;

  fakeAuth.signIn('a@example.org', 'reader-a');
  await renderRouter({ _layout: RootLayout, plans: PlansScreen }, { initialUrl: '/plans' });
  expect(await screen.findByRole('header', { name: 'Free, your current plan' })).toBeTruthy();
  await act(async () => {
    await fakeAuth.signOut();
  });
  expect(screen.getByRole('header', { name: 'Gold' })).toBeTruthy();
});
