import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import { authClient } from '@/auth/client';

/**
 * Loads everything on screen again when a reader signs in, out or switches account: the plan
 * decides which outlets the feed, events and stories show. Not on launch, when the first
 * requests already carry the session.
 */
export function useRefetchOnAccountChange() {
  const queryClient = useQueryClient();
  const session = authClient.useSession();
  const userId = session.isPending ? undefined : (session.data?.user.id ?? null);
  const last = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (userId === undefined) return;
    if (last.current !== undefined && last.current !== userId) {
      void queryClient.invalidateQueries();
    }
    last.current = userId;
  }, [queryClient, userId]);
}
