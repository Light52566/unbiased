import { useQuery } from '@tanstack/react-query';

import { demoMode } from '@/api/client';
import { authClient } from '@/auth/client';
import { hasAnyMethod, useAuthMethods } from '@/auth/methods';
import { accountApi } from '@/settings/api';

/** Query key of GET /me/usage; without a user id it matches every reader's. */
export const usageQueryKey = (userId?: string) => ['usage', ...(userId ? [userId] : [])];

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
  return {
    needsAccount: accounts && !session.isPending && !userId,
    usage: accounts && userId ? usage.data : undefined,
  };
}
