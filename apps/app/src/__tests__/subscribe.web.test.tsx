// On the web the plans screen shows no prices and no buy buttons, even in a build with store
// keys: it says to subscribe in the phone app. The SDK is never loaded.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import { resources } from '@/i18n';
import { Subscribe } from '@/plans/Subscribe';
import { resetPurchasesForTests } from '@/purchases/identity';
import { fakeAuth } from '@/test-utils/fakeAuth';

jest.mock('react-native-purchases', () => {
  throw new Error('react-native-purchases must not be loaded');
});

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US' }],
}));

// Tell React this test drives updates through act().
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = '';
  delete process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY;
  delete process.env.EXPO_PUBLIC_REVENUECAT_ANDROID_KEY;
});

it('says to subscribe in the phone app and shows no prices', async () => {
  process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY = 'appl_test';
  process.env.EXPO_PUBLIC_REVENUECAT_ANDROID_KEY = 'goog_test';
  resetPurchasesForTests();
  fakeAuth.reset();
  fakeAuth.signIn('a@example.org', 'reader-a');

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <Subscribe currentPlan="free" />
      </QueryClientProvider>,
    ),
  );

  expect(container.textContent).toBe(resources.en.plans.web);
  expect(container.querySelector('[role="button"], button')).toBeNull();
  await act(async () => root.unmount());
});
