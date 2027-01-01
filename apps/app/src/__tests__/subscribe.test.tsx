// The paywall on the plans screen in an iOS build with a RevenueCat key: store prices, buy,
// restore, manage, and what the reader is told after each.
import type { Plan, PlanId } from '@unbiased/shared';
import { act, fireEvent, renderRouter, screen, waitFor } from 'expo-router/testing-library';

import RootLayout from '@/app/_layout';
import PlansScreen from '@/app/plans';
import PrivacyScreen from '@/app/privacy';
import TermsScreen from '@/app/terms';
import { resources, setLocale } from '@/i18n';
import { resetPurchasesForTests } from '@/purchases/identity';
import { fakeAuth } from '@/test-utils/fakeAuth';

jest.mock('react-native-purchases', () => {
  let appUser: string | null = null;
  return {
    __esModule: true,
    default: {
      configure: jest.fn(({ appUserID }: { appUserID: string }) => {
        appUser = appUserID;
      }),
      logIn: jest.fn(async (id: string) => {
        appUser = id;
        return {};
      }),
      logOut: jest.fn(async () => ({})),
      getAppUserID: jest.fn(async () => appUser),
      getOfferings: jest.fn(),
      purchasePackage: jest.fn(),
      restorePurchases: jest.fn(),
      showManageSubscriptions: jest.fn(async () => {}),
      getCustomerInfo: jest.fn(async () => ({ managementURL: null })),
    },
    PURCHASES_ERROR_CODE: { PURCHASE_CANCELLED_ERROR: '1', PAYMENT_PENDING_ERROR: '20' },
    DEVICE_IDENTIFIER_COLLECTION_MODE: { MANUAL_ONLY: 'MANUAL_ONLY' },
  };
});

// No waiting between plan checks after a purchase.
jest.mock('@/purchases/waitForPlan', () => ({
  ...jest.requireActual('@/purchases/waitForPlan'),
  PLAN_POLL_DELAYS_MS: [0, 0],
}));

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US', regionCode: 'US' }],
}));

type Sdk = Record<
  'getOfferings' | 'purchasePackage' | 'restorePurchases' | 'showManageSubscriptions',
  jest.Mock
>;
const sdk = (): Sdk => jest.requireMock('react-native-purchases').default;
const { en, tr } = resources;

const PLANS: Plan[] = [
  { id: 'free', snippetWordsPerMonth: 2000, customSources: 0, allSources: false },
  { id: 'gold', snippetWordsPerMonth: 20000, customSources: 5, allSources: true },
  { id: 'diamond', snippetWordsPerMonth: 100000, customSources: 25, allSources: true },
];

// Odd prices on purpose: only the store could have written them.
const pkg = (identifier: string, priceString: string) => ({
  identifier,
  product: { identifier: `${identifier}_monthly`, priceString },
});
const OFFERINGS = {
  all: {
    default: { availablePackages: [pkg('gold', '$4.17'), pkg('diamond', '$11.83')] },
  },
  current: null,
};

const respond = (body: unknown, status = 200) =>
  ({
    ok: status < 400,
    status,
    headers: new Headers(),
    json: async () => body,
    text: async () => JSON.stringify(body),
  }) as Response;

/** The plan GET /me/usage reports; a test changes it to play the API's webhook. */
let planNow: PlanId = 'free';
/** How GET /me/usage answers: with the plan, with a 503, or not at all. */
let usageAnswer: 'ok' | 'fail' | 'never' = 'ok';

function mockApi() {
  global.fetch = jest.fn(async (url: string) => {
    const path = new URL(url, 'http://test.invalid').pathname;
    if (path.endsWith('/auth/providers')) {
      return respond({ emailLink: true, apple: false, google: false });
    }
    if (path.endsWith('/plans')) return respond({ plans: PLANS });
    if (path.endsWith('/me/usage')) {
      if (usageAnswer === 'never') return new Promise<Response>(() => {});
      if (usageAnswer === 'fail') return respond({ error: 'unavailable' }, 503);
      const plan = PLANS.find((p) => p.id === planNow)!;
      return respond({
        plan,
        snippetWords: {
          used: 0,
          limit: plan.snippetWordsPerMonth,
          resetsAt: '2027-01-01T00:00:00Z',
        },
        customSources: { used: 0, limit: plan.customSources },
      });
    }
    return respond({ sources: [], axes: [] });
  }) as unknown as typeof fetch;
}

async function openPlans({ plan = 'free' as PlanId, signedIn = true } = {}) {
  planNow = plan;
  if (signedIn) fakeAuth.signIn('ayse@example.org', 'reader-a');
  mockApi();
  return renderRouter(
    { _layout: RootLayout, plans: PlansScreen, privacy: PrivacyScreen, terms: TermsScreen },
    { initialUrl: '/plans' },
  );
}

beforeEach(() => {
  process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY = 'appl_test';
  resetPurchasesForTests();
  fakeAuth.reset();
  jest.clearAllMocks();
  usageAnswer = 'ok';
  sdk().getOfferings.mockResolvedValue(OFFERINGS);
});

afterEach(async () => {
  delete process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY;
  await act(() => setLocale('en'));
});

describe('paywall', () => {
  it("shows the store's prices with what Apple asks for next to the buy buttons", async () => {
    await openPlans();

    expect(await screen.findByText('$4.17 per month')).toBeTruthy();
    expect(screen.getByText('$11.83 per month')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Get Gold for $4.17 per month' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Get Diamond for $11.83 per month' })).toBeTruthy();
    expect(screen.getByText(en.plans.renewsIos)).toBeTruthy();
    expect(screen.getByText(en.plans.cancelIos)).toBeTruthy();
    expect(screen.getByRole('link', { name: en.privacy.link })).toBeTruthy();
    expect(screen.getByRole('button', { name: en.plans.restore })).toBeTruthy();
    expect(screen.queryByText(en.plans.notForSale)).toBeNull();
  });

  it('links the terms next to the privacy policy, once, and opens them', async () => {
    await openPlans();
    await screen.findByText('$4.17 per month');

    // The plans screen's own terms line is left out: one terms link, beside the buy buttons.
    expect(screen.getAllByRole('link', { name: en.terms.link })).toHaveLength(1);
    expect(screen.queryByText(en.plans.termsIntro, { exact: false })).toBeNull();

    await fireEvent.press(screen.getByRole('link', { name: en.terms.link }));
    expect(await screen.findByText(en.terms.sections[0]!.title)).toBeTruthy();
  });

  it('buys Gold and says so once the API has it', async () => {
    await openPlans();
    sdk().purchasePackage.mockImplementation(async () => {
      planNow = 'gold';
      return {};
    });

    await fireEvent.press(await screen.findByRole('button', { name: /^Get Gold/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent("You're on Gold now.");
    expect(sdk().purchasePackage).toHaveBeenCalledWith(OFFERINGS.all.default.availablePackages[0]);
    expect(await screen.findByRole('header', { name: 'Gold, your current plan' })).toBeTruthy();
    // No buy button for the plan the reader is on.
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Get Gold/ })).toBeNull());
  });

  it('says a change from Diamond to Gold starts at the next renewal, not that it is stuck', async () => {
    await openPlans({ plan: 'diamond' });
    sdk().purchasePackage.mockResolvedValue({});

    expect(await screen.findByRole('header', { name: 'Diamond, your current plan' })).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Get Diamond/ })).toBeNull());
    await fireEvent.press(await screen.findByRole('button', { name: /^Get Gold/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Gold starts at your next renewal. Until then you keep Diamond.',
    );
  });

  it('says when the store is still confirming, and nothing when the reader cancels', async () => {
    await openPlans();
    sdk().purchasePackage.mockRejectedValueOnce({ code: '20' });
    await fireEvent.press(await screen.findByRole('button', { name: /^Get Diamond/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(en.plans.outcome.pending);

    sdk().purchasePackage.mockRejectedValueOnce({ code: '1', userCancelled: true });
    await fireEvent.press(screen.getByRole('button', { name: /^Get Diamond/ }));
    await waitFor(() => expect(sdk().purchasePackage).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('alert')).toBeNull();

    sdk().purchasePackage.mockRejectedValueOnce({ code: '2' });
    await fireEvent.press(screen.getByRole('button', { name: /^Get Diamond/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(en.plans.outcome.error);
  });

  it('restores purchases and opens the store to manage or cancel', async () => {
    await openPlans();
    sdk().restorePurchases.mockResolvedValueOnce({ entitlements: { active: {} } });
    await fireEvent.press(await screen.findByRole('button', { name: en.plans.restore }));
    expect(await screen.findByRole('alert')).toHaveTextContent(en.plans.outcome.nothingToRestore);

    sdk().restorePurchases.mockImplementationOnce(async () => {
      planNow = 'diamond';
      return { entitlements: { active: { diamond: {} } } };
    });
    await fireEvent.press(screen.getByRole('button', { name: en.plans.restore }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(en.plans.outcome.restored),
    );

    await fireEvent.press(screen.getByRole('button', { name: en.plans.manage }));
    expect(sdk().showManageSubscriptions).toHaveBeenCalled();
  });

  it('asks a signed-out reader to sign in and shows no prices', async () => {
    await openPlans({ signedIn: false });
    expect(await screen.findByText(en.plans.signInToBuy)).toBeTruthy();
    expect(screen.queryByText(/per month/)).toBeNull();
    expect(sdk().getOfferings).not.toHaveBeenCalled();
    // No buy buttons, so the plans screen links the terms itself.
    expect(screen.getByText(en.plans.termsIntro, { exact: false })).toBeTruthy();
    expect(screen.getAllByRole('link', { name: en.plans.termsLink })).toHaveLength(1);
  });

  it('says when the store could not be reached, and tries again', async () => {
    sdk().getOfferings.mockRejectedValue(new Error('store down'));
    await openPlans();
    // The app's query client retries once before showing the error.
    expect(await screen.findByRole('alert', {}, { timeout: 5000 })).toHaveTextContent(
      en.plans.storeError,
    );
    sdk().getOfferings.mockResolvedValue(OFFERINGS);
    await fireEvent.press(screen.getByRole('button', { name: en.plans.retry }));
    expect(await screen.findByText('$4.17 per month')).toBeTruthy();
  });

  it('offers nothing to buy while the plan is loading, but keeps restore and manage', async () => {
    usageAnswer = 'never';
    await openPlans({ plan: 'gold' });

    expect(await screen.findByLabelText(en.plans.planLoading)).toBeTruthy();
    expect(screen.getByRole('button', { name: en.plans.restore })).toBeTruthy();
    expect(screen.getByRole('button', { name: en.plans.manage })).toBeTruthy();
    expect(sdk().getOfferings).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /^Get / })).toBeNull();
    expect(screen.queryByText(/per month/)).toBeNull();
  });

  it('says when the plan could not be loaded, then tries again and offers the right plans', async () => {
    usageAnswer = 'fail';
    await openPlans({ plan: 'gold' });

    // The app's query client retries once before showing the error.
    expect(await screen.findByRole('alert', {}, { timeout: 5000 })).toHaveTextContent(
      en.plans.planError,
    );
    expect(screen.queryByRole('button', { name: /^Get / })).toBeNull();
    expect(screen.getByRole('button', { name: en.plans.restore })).toBeTruthy();
    expect(screen.getByRole('button', { name: en.plans.manage })).toBeTruthy();

    usageAnswer = 'ok';
    await fireEvent.press(screen.getByRole('button', { name: en.plans.retry }));

    expect(await screen.findByRole('button', { name: /^Get Diamond/ })).toBeTruthy();
    // The reader is on Gold: no button to buy it again.
    expect(screen.queryByRole('button', { name: /^Get Gold/ })).toBeNull();
    expect(screen.queryByText(en.plans.planError)).toBeNull();
  });

  it('turns off manage while a purchase is running', async () => {
    await openPlans();
    let finish: (value: object) => void = () => {};
    sdk().purchasePackage.mockImplementation(() => new Promise((resolve) => (finish = resolve)));

    await fireEvent.press(await screen.findByRole('button', { name: /^Get Gold/ }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: en.plans.manage })).toBeDisabled(),
    );
    expect(screen.getByRole('button', { name: en.plans.restore })).toBeDisabled();

    await act(async () => finish({}));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: en.plans.manage })).toBeEnabled(),
    );
  });

  it('speaks Turkish', async () => {
    await act(() => setLocale('tr'));
    await openPlans();
    expect(await screen.findByText('Aylık $4.17')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Altın planını aylık $4.17 karşılığında al' }));
    expect(screen.getByText(tr.plans.renewsIos)).toBeTruthy();
    expect(screen.getByRole('button', { name: tr.plans.restore })).toBeTruthy();
    expect(screen.getByRole('button', { name: tr.plans.manage })).toBeTruthy();
    expect(screen.getByRole('link', { name: tr.privacy.link })).toBeTruthy();
    expect(screen.getAllByRole('link', { name: tr.terms.link })).toHaveLength(1);
  });
});
