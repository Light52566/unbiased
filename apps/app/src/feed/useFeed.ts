import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { feedQueryKey, type FeedFilter } from '@unbiased/shared';

import { api } from '@/api/client';

export const FEED_PAGE_SIZE = 20;

/**
 * The feed as pages; `fetchNextPage` follows `nextCursor` until the API returns null.
 * Nothing is fetched while `enabled` is false (e.g. before the source choice is loaded).
 */
export function useFeed(filter: FeedFilter = {}, { enabled = true }: { enabled?: boolean } = {}) {
  return useInfiniteQuery({
    queryKey: feedQueryKey(filter),
    queryFn: ({ pageParam, signal }) =>
      api.getFeed({ filter, cursor: pageParam, limit: FEED_PAGE_SIZE, signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    // Keep the old stories (and the filter bar above them) on screen while a new filter loads.
    placeholderData: keepPreviousData,
    enabled,
  });
}
