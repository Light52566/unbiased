import { skipToken, useQuery } from '@tanstack/react-query';
import { eventQueryKey } from '@unbiased/shared';

import { api } from '@/api/client';
import { isNotFound } from '@/story/useArticle';

/**
 * One event with its member articles and coverage spread (GET /events/{id}). A 404 is final,
 * so it is not retried. With no id the query is skipped; the caller shows not-found.
 */
export function useEvent(id: string | undefined) {
  return useQuery({
    queryKey: eventQueryKey(id ?? ''),
    queryFn: id ? ({ signal }) => api.getEvent(id, { signal }) : skipToken,
    retry: (failureCount, error) => !isNotFound(error) && failureCount < 1,
    staleTime: 5 * 60 * 1000,
  });
}
