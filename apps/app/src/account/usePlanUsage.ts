import { useQuery } from '@tanstack/react-query';

import { demoMode } from '@/api/client';
import { authClient } from '@/auth/client';
import { hasAnyMethod, useAuthMethods } from '@/auth/methods';
import { accountApi } from '@/settings/api';

/** Query key of GET /me/usage; without a user id it matches every reader's. */
export const usageQueryKey = (userId?: string) => ['usage', ...(userId ? [userId] : [])];

/**
 * Whether the signed-in reader's plan is known. `ready`: loaded, or there is no plan to load
 * (nobody signed in, or no accounts on this server); `loading`: still asking; `error`: GET
 * /me/usage (or the sign-in methods it depends on) failed.
 */
export type PlanStatus = 'loading' | 'error' | 'ready';

/**
 * The signed-in reader's plan and usage, and whether scoring and adding a source need them
 * to sign in first (`needsAccount`): only where the server has a sign-in method on.
 */
export function usePlanUsage() {
  const session = authClient.useSession();
  const methods = useAuthMethods();
  const userId = session.data?.user.id;
  const accounts = !demoMode && !!methods.data && hasAnyMethod(methods.data);
  const usage = useQuery({
    queryKey: usageQueryKey(userId),
    queryFn: ({ signal }) => accountApi.getUsage({ signal }),
    enabled: accounts && !!userId,
  });

  let planStatus: PlanStatus = 'ready';
  // A failed refetch keeps the plan loaded before it: that is still known.
  if (userId && !demoMode && !usage.data) {
    if (methods.isPending) planStatus = 'loading';
    else if (methods.isError) planStatus = 'error';
    else if (accounts && usage.isError) planStatus = 'error';
    else if (accounts && usage.isPending) planStatus = 'loading';
  }

  return {
    needsAccount: accounts && !session.isPending && !userId,
    usage: accounts && userId ? usage.data : undefined,
    planStatus,
    /** Asks again for whatever failed. */
    retryPlan: () => {
      if (methods.isError) void methods.refetch();
      else void usage.refetch();
    },
  };
}
