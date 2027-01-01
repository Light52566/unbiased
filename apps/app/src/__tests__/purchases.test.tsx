import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Plan, PlanId, PlanUsage } from '@unbiased/shared';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { Linking } from 'react-native';

import { resetPurchasesForTests } from '@/purchases/identity';
import { keyOrDefault, purchasesKey } from '@/purchases/sdk';
import { usePurchases } from '@/purchases/usePurchases';
import { usePurchasesIdentity } from '@/purchases/usePurchasesIdentity';
import { waitForPlan } from '@/purchases/waitForPlan';
import { accountApi } from '@/settings/api';
import { fakeAuth } from '@/test-utils/fakeAuth';

// A stand-in for RevenueCat's SDK: remembers its app user id, answers what each test sets.
jest.mock('react-native-purchases', () => {
  let appUser: string | null = null;
  const sdk = {
    configure: jest.fn(({ appUserID }: { appUserID: string }) => {
      appUser = appUserID;
    }),
    logIn: jest.fn(async (id: string) => {
      appUser = id;
      return { created: false };
    }),
    logOut: jest.fn(async () => {
      appUser = '$RCAnonymousID:test';
      return {};
    }),
    getAppUserID: jest.fn(async () => appUser),
    getOfferings: jest.fn(),
    purchasePackage: jest.fn(),
    restorePurchases: jest.fn(),
    showManageSubscriptions: jest.fn(async () => {}),
    getCustomerInfo: jest.fn(async () => ({ managementURL: null })),
    resetForTests: () => {
      appUser = null;
    },
  };
  return {
    __esModule: true,
    default: sdk,
    PURCHASES_ERROR_CODE: { PURCHASE_CANCELLED_ERROR: '1', PAYMENT_PENDING_ERROR: '20' },
    DEVICE_IDENTIFIER_COLLECTION_MODE: { MANUAL_ONLY: 'MANUAL_ONLY' },
  };
});

type FakeSdk = {
  [
    K in
      | 'configure'
      | 'logIn'
      | 'logOut'
      | 'getOfferings'
      | 'purchasePackage'
      | 'restorePurchases'
      | 'showManageSubscriptions'
  ]: jest.Mock;
} & { resetForTests(): void };
const sdk = (): FakeSdk => jest.requireMock('react-native-purchases').default;

const plan = (id: PlanId): Plan => ({
  id,
  snippetWordsPerMonth: 100,
  customSources: 0,
  allSources: id !== 'free',
});
const usageOn = (id: PlanId): PlanUsage => ({
  plan: plan(id),
  snippetWords: { used: 0, limit: 100, resetsAt: '2027-01-01T00:00:00.000Z' },
  customSources: { used: 0, limit: 0 },
  storeSubscription: id !== 'free',
});

// Prices come from the store, in its words; the app never writes one.
const pkg = (identifier: string, priceString: string) => ({
  identifier,
  product: { identifier: `${identifier}_monthly`, priceString },
});
const OFFERINGS = {
  all: {
    default: {
      identifier: 'default',
      availablePackages: [pkg('gold', '150,00 TL'), pkg('diamond', '500,00 TL')],
    },
  },
  current: null,
};

const NO_WAIT = [0, 0, 0];

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/** The identity hook (as in the root layout) and the screen's hook, together. */
function renderPurchases() {
  return renderHook(
    () => {
      usePurchasesIdentity();
      return usePurchases({ pollDelaysMs: NO_WAIT });
    },
    { wrapper },
  );
}

let getUsage: jest.SpyInstance;

beforeEach(() => {
  process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY = 'appl_test';
  resetPurchasesForTests();
  fakeAuth.reset();
  jest.clearAllMocks();
  sdk().resetForTests();
  sdk().getOfferings.mockResolvedValue(OFFERINGS);
  getUsage = jest.spyOn(accountApi, 'getUsage').mockResolvedValue(usageOn('free'));
});

afterEach(() => {
  delete process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY;
  getUsage.mockRestore();
});

describe('where purchases are unavailable', () => {
  it('says unavailable with no key (purchases-unavailable.test.tsx: never loads it)', async () => {
    delete process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY;
    await act(async () => fakeAuth.signIn('a@example.org', 'reader-a'));
    const { result } = await renderPurchases();
    expect(result.current.status).toBe('unavailable');
    expect(result.current.packages).toEqual([]);
    expect(result.current.needsSignIn).toBe(false);
    await act(async () => {
      expect(await result.current.buy('gold')).toBe('error');
      expect(await result.current.restore()).toBe('error');
    });
    expect(sdk().configure).not.toHaveBeenCalled();
  });

  it("uses app.json's iOS key unless the build's env has a non-empty one", () => {
    expect(keyOrDefault(undefined, 'appl_default')).toBe('appl_default');
    // An OTA job with the env var unset or empty must not switch buying off.
    expect(keyOrDefault('', 'appl_default')).toBe('appl_default');
    expect(keyOrDefault('  ', 'appl_default')).toBe('appl_default');
    expect(keyOrDefault('appl_env', 'appl_default')).toBe('appl_env');
    expect(keyOrDefault(undefined, undefined)).toBeUndefined();
    expect(keyOrDefault(undefined, 42)).toBeUndefined();
  });

  it('has no key in Expo Go, on the web or for an empty value', () => {
    const keys = { iosKey: 'appl_x', androidKey: 'goog_x' };
    expect(purchasesKey({ os: 'ios', ...keys })).toBe('appl_x');
    expect(purchasesKey({ os: 'android', ...keys })).toBe('goog_x');
    expect(purchasesKey({ os: 'ios', executionEnvironment: 'storeClient', ...keys })).toBeNull();
    expect(purchasesKey({ os: 'web', ...keys })).toBeNull();
    expect(purchasesKey({ os: 'ios', iosKey: '  ' })).toBeNull();
    expect(purchasesKey({ os: 'android', iosKey: 'appl_x' })).toBeNull();
  });
});

describe('who RevenueCat thinks is buying', () => {
  it('waits for a sign-in, then configures with the user id and no personal data', async () => {
    const { result } = await renderPurchases();
    expect(result.current.status).toBe('ready');
    expect(result.current.needsSignIn).toBe(true);
    expect(result.current.packages).toEqual([]);
    expect(sdk().configure).not.toHaveBeenCalled();
    await act(async () => {
      expect(await result.current.buy('gold')).toBe('signInNeeded');
    });
    expect(sdk().purchasePackage).not.toHaveBeenCalled();

    await act(async () => fakeAuth.signIn('a@example.org', 'reader-a'));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    await waitFor(() => expect(result.current.packages).toHaveLength(2));
    expect(sdk().configure).toHaveBeenCalledTimes(1);
    const config = sdk().configure.mock.calls[0][0];
    expect(config).toEqual({
      apiKey: 'appl_test',
      appUserID: 'reader-a',
      deviceIdentifierCollectionMode: 'MANUAL_ONLY',
      diagnosticsEnabled: false,
    });
    expect(JSON.stringify(config)).not.toContain('a@example.org');
  });

  it('logs out on sign-out and logs the next reader in, so purchases never cross readers', async () => {
    await act(async () => fakeAuth.signIn('a@example.org', 'reader-a'));
    const { result } = await renderPurchases();
    await waitFor(() => expect(result.current.packages).toHaveLength(2));

    await act(async () => {
      await fakeAuth.signOut();
    });
    await waitFor(() => expect(sdk().logOut).toHaveBeenCalledTimes(1));
    expect(result.current.needsSignIn).toBe(true);
    expect(result.current.packages).toEqual([]);

    await act(async () => fakeAuth.signIn('b@example.org', 'reader-b'));
    await waitFor(() => expect(sdk().logIn).toHaveBeenCalledWith('reader-b'));
    await waitFor(() => expect(result.current.packages).toHaveLength(2));
    sdk().purchasePackage.mockResolvedValue({});
    getUsage.mockResolvedValue(usageOn('gold'));
    await act(async () => {
      expect(await result.current.buy('gold')).toBe('done');
    });
    expect(sdk().configure).toHaveBeenCalledTimes(1);
  });

  it("refuses to buy while RevenueCat is still on another reader's id", async () => {
    await act(async () => fakeAuth.signIn('a@example.org', 'reader-a'));
    const { result } = await renderPurchases();
    await waitFor(() => expect(result.current.packages).toHaveLength(2));
    sdk().logIn.mockRejectedValue(new Error('offline'));

    await act(async () => fakeAuth.signIn('b@example.org', 'reader-b'));
    await waitFor(() => expect(sdk().logIn).toHaveBeenCalledWith('reader-b'));
    await act(async () => {
      expect(await result.current.restore()).toBe('signInNeeded');
    });
    expect(sdk().restorePurchases).not.toHaveBeenCalled();
  });
});

describe('buying', () => {
  async function signedIn() {
    await act(async () => fakeAuth.signIn('a@example.org', 'reader-a'));
    const hook = await renderPurchases();
    await waitFor(() => expect(hook.result.current.packages).toHaveLength(2));
    return hook.result;
  }

  it("lists Gold and Diamond with the store's own price text", async () => {
    const result = await signedIn();
    expect(result.current.packages).toEqual([
      { plan: 'gold', priceText: '150,00 TL' },
      { plan: 'diamond', priceText: '500,00 TL' },
    ]);
  });

  it('says error when the store does not answer', async () => {
    sdk().getOfferings.mockRejectedValue(new Error('store down'));
    await act(async () => fakeAuth.signIn('a@example.org', 'reader-a'));
    const { result } = await renderPurchases();
    await waitFor(() => expect(result.current.status).toBe('error'));
  });

  it('is done once the API has the new plan, not when the store answers', async () => {
    const result = await signedIn();
    sdk().purchasePackage.mockResolvedValue({ customerInfo: { entitlements: { active: {} } } });
    getUsage
      .mockResolvedValueOnce(usageOn('free'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(usageOn('diamond'));
    let outcome;
    await act(async () => {
      outcome = await result.current.buy('diamond');
    });
    expect(outcome).toBe('done');
    expect(sdk().purchasePackage).toHaveBeenCalledWith(OFFERINGS.all.default.availablePackages[1]);
    expect(getUsage).toHaveBeenCalledTimes(3);
    expect(result.current.busy).toBeNull();
  });

  it('is pending when the API still has the old plan after every try', async () => {
    const result = await signedIn();
    sdk().purchasePackage.mockResolvedValue({
      customerInfo: { entitlements: { active: { gold: {} } } },
    });
    await act(async () => {
      expect(await result.current.buy('gold')).toBe('pending');
    });
    expect(getUsage).toHaveBeenCalledTimes(NO_WAIT.length);
  });

  it('treats a cancelled purchase as no error and asks the API nothing', async () => {
    const result = await signedIn();
    sdk().purchasePackage.mockRejectedValue({ code: '1', userCancelled: true });
    await act(async () => {
      expect(await result.current.buy('gold')).toBe('cancelled');
    });
    expect(getUsage).not.toHaveBeenCalled();
  });

  it('is pending while a purchase waits for approval (Ask to Buy)', async () => {
    const result = await signedIn();
    sdk().purchasePackage.mockRejectedValue({ code: '20', userCancelled: false });
    await act(async () => {
      expect(await result.current.buy('gold')).toBe('pending');
    });
  });

  it('reports any other store failure as an error', async () => {
    const result = await signedIn();
    sdk().purchasePackage.mockRejectedValue({ code: '2', userCancelled: false });
    await act(async () => {
      expect(await result.current.buy('gold')).toBe('error');
    });
  });

  it('restores: waits for the plan the store account has, or says there is none', async () => {
    const result = await signedIn();
    sdk().restorePurchases.mockResolvedValue({
      entitlements: { active: { gold: {}, diamond: {} } },
    });
    getUsage.mockResolvedValue(usageOn('diamond'));
    await act(async () => {
      expect(await result.current.restore()).toBe('done');
    });

    sdk().restorePurchases.mockResolvedValue({ entitlements: { active: {} } });
    await act(async () => {
      expect(await result.current.restore()).toBe('nothingToRestore');
    });

    sdk().restorePurchases.mockRejectedValue({ code: '2' });
    await act(async () => {
      expect(await result.current.restore()).toBe('error');
    });
  });

  it("opens the store's manage subscription page", async () => {
    const result = await signedIn();
    await act(async () => {
      await result.current.manage();
    });
    expect(sdk().showManageSubscriptions).toHaveBeenCalled();
  });
});

describe('manage without the SDK', () => {
  it("opens the App Store's subscriptions page", async () => {
    delete process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY;
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    const { result } = await renderPurchases();
    await act(async () => {
      await result.current.manage();
    });
    expect(open).toHaveBeenCalledWith('https://apps.apple.com/account/subscriptions');
    open.mockRestore();
  });
});

describe('waitForPlan', () => {
  it('waits the given delays and stops at the target plan', async () => {
    const waits: number[] = [];
    const plans: PlanId[] = ['free', 'gold'];
    const reached = await waitForPlan(
      async () => plans.shift() ?? 'gold',
      'gold',
      [10, 20, 30],
      async (ms) => {
        waits.push(ms);
      },
    );
    expect(reached).toBe(true);
    expect(waits).toEqual([10, 20]);
  });

  it('waits about 30 seconds in all by default', async () => {
    const waits: number[] = [];
    const reached = await waitForPlan(
      async () => 'free',
      'gold',
      undefined,
      async (ms) => {
        waits.push(ms);
      },
    );
    expect(reached).toBe(false);
    expect(waits.reduce((a, b) => a + b, 0)).toBe(30_000);
  });
});
