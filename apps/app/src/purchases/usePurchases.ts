import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { PlanId } from '@unbiased/shared';
import { useCallback, useState } from 'react';
import { Linking, Platform } from 'react-native';
import type { PurchasesPackage as Package } from 'react-native-purchases';

import { usageQueryKey } from '@/account/usePlanUsage';
import { authClient } from '@/auth/client';
import { accountApi } from '@/settings/api';

import { getPurchases, purchasesUserIs, syncPurchasesUser } from './identity';
import type { PurchasesModule } from './sdk';
import { PLAN_POLL_DELAYS_MS, waitForPlan } from './waitForPlan';

/** The plans sold in the stores, highest first. */
export const PAID_PLANS = ['diamond', 'gold'] as const satisfies readonly PlanId[];
export type PaidPlan = (typeof PAID_PLANS)[number];

/** RevenueCat offering the screen sells; its packages are named after the plans. */
export const OFFERING_ID = 'default';

/** The stores' subscriptions pages, when RevenueCat has no management link (or no SDK). */
const APPLE_SUBSCRIPTIONS_URL = 'https://apps.apple.com/account/subscriptions';
const PLAY_SUBSCRIPTIONS_URL =
  'https://play.google.com/store/account/subscriptions?package=app.unbiasednews';

/** A plan on sale, with the price text the store gave, in the reader's currency and language. */
export interface StorePackage {
  plan: PaidPlan;
  priceText: string;
}

/**
 * `unavailable`: no in-app purchases here (web, Expo Go, no key); `loading`: asking the store;
 * `ready`: packages loaded, or nobody signed in (`needsSignIn`); `error`: the store didn't answer.
 */
export type PurchasesStatus = 'unavailable' | 'loading' | 'ready' | 'error';

/**
 * What a buy or restore came to. `done`: the API now has the plan. `pending`: the store took
 * it (or is waiting for approval, e.g. Ask to Buy) but the API has not heard yet. `cancelled`:
 * the reader closed the store sheet. `nothingToRestore`: no subscription on this store account.
 * `signInNeeded`: nobody (or not this reader) is set up to buy.
 */
export type PurchaseOutcome =
  'done' | 'pending' | 'cancelled' | 'nothingToRestore' | 'signInNeeded' | 'error';

export interface UsePurchasesOptions {
  /** Waits between plan checks after a purchase; tests make them short. */
  pollDelaysMs?: readonly number[];
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error && 'code' in error) return String(error.code);
  return undefined;
}

function outcomeOfError(sdk: PurchasesModule, error: unknown): PurchaseOutcome {
  const code = errorCode(error);
  const cancelled =
    code === sdk.PURCHASES_ERROR_CODE.PURCHASE_CANCELLED_ERROR ||
    (typeof error === 'object' && !!error && 'userCancelled' in error && !!error.userCancelled);
  if (cancelled) return 'cancelled';
  if (code === sdk.PURCHASES_ERROR_CODE.PAYMENT_PENDING_ERROR) return 'pending';
  return 'error';
}

/**
 * In-app subscriptions for the plans screen: the Gold and Diamond packages with the store's
 * price text, buy, restore and the store's "manage subscription" page. Only a signed-in
 * reader can buy or restore. Nothing is unlocked from the store's answer: after it the plan
 * is fetched again from GET /me/usage until the API has it.
 */
export function usePurchases({ pollDelaysMs = PLAN_POLL_DELAYS_MS }: UsePurchasesOptions = {}) {
  const queryClient = useQueryClient();
  const session = authClient.useSession();
  const userId = session.data?.user.id;
  const purchases = getPurchases();
  const [busy, setBusy] = useState<'buy' | 'restore' | null>(null);

  const offering = useQuery({
    queryKey: ['purchases', 'offering', userId],
    enabled: !!purchases && !!userId,
    queryFn: async () => {
      if (!purchases || !userId) return {};
      await syncPurchasesUser(userId);
      const offerings = await purchases.sdk.default.getOfferings();
      const current = offerings.all[OFFERING_ID] ?? offerings.current;
      const byPlan: Partial<Record<PaidPlan, Package>> = {};
      for (const pkg of current?.availablePackages ?? []) {
        const plan = PAID_PLANS.find((id) => id === pkg.identifier);
        if (plan) byPlan[plan] = pkg;
      }
      return byPlan;
    },
  });

  /** Until the API reports `target`; then everything is loaded again for the new plan. */
  const settle = useCallback(
    async (forUser: string, target: PlanId): Promise<PurchaseOutcome> => {
      const reached = await waitForPlan(
        async () => {
          const usage = await accountApi.getUsage();
          queryClient.setQueryData(usageQueryKey(forUser), usage);
          return usage.plan.id;
        },
        target,
        pollDelaysMs,
      );
      if (!reached) return 'pending';
      void queryClient.invalidateQueries();
      return 'done';
    },
    [pollDelaysMs, queryClient],
  );

  /** Ready to act for this reader: RevenueCat is on their user id and no one else's. */
  const readyFor = useCallback(
    async (forUser: string | undefined) => {
      if (!purchases || !forUser) return false;
      try {
        await syncPurchasesUser(forUser);
        return await purchasesUserIs(forUser);
      } catch {
        return false;
      }
    },
    [purchases],
  );

  const buy = useCallback(
    async (plan: PaidPlan): Promise<PurchaseOutcome> => {
      const pkg = offering.data?.[plan];
      if (!userId) return 'signInNeeded';
      if (!purchases || !pkg) return 'error';
      setBusy('buy');
      try {
        if (!(await readyFor(userId))) return 'signInNeeded';
        try {
          await purchases.sdk.default.purchasePackage(pkg);
        } catch (error) {
          return outcomeOfError(purchases.sdk, error);
        }
        return await settle(userId, plan);
      } finally {
        setBusy(null);
      }
    },
    [offering.data, purchases, readyFor, settle, userId],
  );

  const restore = useCallback(async (): Promise<PurchaseOutcome> => {
    if (!userId) return 'signInNeeded';
    if (!purchases) return 'error';
    setBusy('restore');
    try {
      if (!(await readyFor(userId))) return 'signInNeeded';
      let active: Record<string, unknown>;
      try {
        active = (await purchases.sdk.default.restorePurchases()).entitlements.active;
      } catch (error) {
        return outcomeOfError(purchases.sdk, error);
      }
      // Entitlements are named after the plans. Only tells us what to wait for.
      const target = PAID_PLANS.find((plan) => plan in active);
      if (!target) return 'nothingToRestore';
      return await settle(userId, target);
    } finally {
      setBusy(null);
    }
  }, [purchases, readyFor, settle, userId]);

  /** Opens the store's own page to change or cancel the subscription. */
  const manage = useCallback(async (): Promise<void> => {
    const ready = purchases && (await readyFor(userId));
    if (ready && Platform.OS === 'ios') {
      await purchases.sdk.default.showManageSubscriptions();
      return;
    }
    const url = ready ? (await purchases.sdk.default.getCustomerInfo()).managementURL : null;
    await Linking.openURL(
      url ?? (Platform.OS === 'ios' ? APPLE_SUBSCRIPTIONS_URL : PLAY_SUBSCRIPTIONS_URL),
    );
  }, [purchases, readyFor, userId]);

  let status: PurchasesStatus;
  if (!purchases) status = 'unavailable';
  else if (!userId) status = 'ready';
  else if (offering.isPending) status = 'loading';
  else if (offering.isError) status = 'error';
  else status = 'ready';

  const packages: StorePackage[] = [];
  for (const plan of [...PAID_PLANS].reverse()) {
    const pkg = offering.data?.[plan];
    if (pkg) packages.push({ plan, priceText: pkg.product.priceString });
  }

  return {
    status,
    /** Gold then Diamond, those the store offers; empty until loaded or when signed out. */
    packages: userId ? packages : [],
    /** Buying and restoring need a signed-in reader. */
    needsSignIn: !!purchases && !userId,
    busy,
    buy,
    restore,
    manage,
    retry: () => void offering.refetch(),
  };
}
