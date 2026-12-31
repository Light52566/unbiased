// The web app has no in-app purchases, even with a key set: the SDK is never loaded.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react-native';
import type { ReactNode } from 'react';

import { resetPurchasesForTests } from '@/purchases/identity';
import { usePurchases } from '@/purchases/usePurchases';
import { usePurchasesIdentity } from '@/purchases/usePurchasesIdentity';
import { fakeAuth } from '@/test-utils/fakeAuth';

jest.mock('react-native-purchases', () => {
  throw new Error('react-native-purchases must not be loaded');
});

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
}

it('says unavailable on the web and never loads the SDK', async () => {
  process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY = 'appl_test';
  process.env.EXPO_PUBLIC_REVENUECAT_ANDROID_KEY = 'goog_test';
  resetPurchasesForTests();
  fakeAuth.reset();
  fakeAuth.signIn('a@example.org', 'reader-a');
  const { result } = await renderHook(
    () => {
      usePurchasesIdentity();
      return usePurchases();
    },
    { wrapper },
  );
  expect(result.current.status).toBe('unavailable');
  expect(result.current.packages).toEqual([]);
  await act(async () => {
    expect(await result.current.buy('gold')).toBe('error');
  });
  delete process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY;
  delete process.env.EXPO_PUBLIC_REVENUECAT_ANDROID_KEY;
});
