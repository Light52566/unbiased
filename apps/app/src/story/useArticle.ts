import { skipToken, useQuery } from '@tanstack/react-query';
import { ApiError, articleQueryKey } from '@unbiased/shared';

import { api } from '@/api/client';

/** True when the API said the article does not exist. */
export function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

/**
 * One article with its source. A 404 is final, so it is not retried.
 * With no id the query is skipped and stays pending; the caller shows not-found.
 */
export function useArticle(id: string | undefined) {
  return useQuery({
    queryKey: articleQueryKey(id ?? ''),
    queryFn: id ? ({ signal }) => api.getArticle(id, { signal }) : skipToken,
    retry: (failureCount, error) => !isNotFound(error) && failureCount < 1,
  });
}
