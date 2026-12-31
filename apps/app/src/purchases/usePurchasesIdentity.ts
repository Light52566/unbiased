import { useEffect } from 'react';

import { authClient } from '@/auth/client';

import { purchasesAvailable, syncPurchasesUser } from './identity';

/**
 * Keeps RevenueCat on the signed-in reader: configures or logs in when a reader signs in,
 * logs out when they sign out or delete their account (both end the session). Does nothing
 * where purchases are unavailable (web, Expo Go, no key).
 */
export function usePurchasesIdentity(): void {
  const session = authClient.useSession();
  const userId = session.isPending ? undefined : (session.data?.user.id ?? null);
  useEffect(() => {
    if (userId === undefined || !purchasesAvailable()) return;
    // A failure leaves RevenueCat on the previous user; purchasesUserIs() then blocks buying,
    // and the next sign-in change tries again.
    syncPurchasesUser(userId).catch(() => {});
  }, [userId]);
}
