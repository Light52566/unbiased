// On the web the plans screen shows no prices and no buy buttons, even in a build with store
// keys: it says to subscribe in the phone app, and links the terms. The SDK is never loaded.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ExpoRoot } from 'expo-router';
import { getMockContext } from 'expo-router/testing-library';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Text } from 'react-native';

import RootLayout from '@/app/_layout';
import PlansScreen from '@/app/plans';
import TermsScreen from '@/app/terms';
import { WEB_FOOTER_ID } from '@/components/WebFooter';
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

it('shows what it is given in place of its links, and no links of its own', async () => {
  resetPurchasesForTests();
  fakeAuth.reset();

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <Subscribe currentPlan={undefined} withoutLinks={<Text>terms line</Text>} />
      </QueryClientProvider>,
    ),
  );

  expect(container.textContent).toBe(`${resources.en.plans.web}terms line`);
  expect(container.querySelector('a')).toBeNull();
  await act(async () => root.unmount());
});

it('links the terms once from the plans screen, besides the footer', async () => {
  const importMode = process.env.EXPO_ROUTER_IMPORT_MODE;
  process.env.EXPO_ROUTER_IMPORT_MODE = 'sync';
  resetPurchasesForTests();
  fakeAuth.reset();
  global.fetch = jest.fn(async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    json: async () => ({ plans: [] }),
    text: async () => JSON.stringify({ plans: [] }),
  })) as unknown as typeof fetch;

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const routes = { _layout: RootLayout, plans: PlansScreen, terms: TermsScreen };
  await act(async () =>
    root.render(<ExpoRoot context={getMockContext(routes)} location="/plans" />),
  );

  const footer = container.querySelector(`#${WEB_FOOTER_ID}`);
  const pageLinks = Array.from(container.querySelectorAll('a[href="/terms"]')).filter(
    (a) => !footer?.contains(a),
  );
  expect(pageLinks.map((a) => a.textContent)).toEqual([resources.en.plans.termsLink]);
  expect(container.textContent).toContain(resources.en.plans.termsIntro);

  await act(async () => root.unmount());
  if (importMode === undefined) delete process.env.EXPO_ROUTER_IMPORT_MODE;
  else process.env.EXPO_ROUTER_IMPORT_MODE = importMode;
});
