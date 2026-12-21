import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { feedQueryKey, type FeedFilter, type FeedOrder } from '@unbiased/shared';

import { readerApi } from '@/api/reader';

export const FEED_PAGE_SIZE = 20;

/**
 * The feed as pages; `fetchNextPage` follows `nextCursor` until the API returns null.
 * `order` picks newest first or balanced toward a target spread.
 * Nothing is fetched while `enabled` is false (e.g. before the source choice is loaded).
 */
export function useFeed(
  filter: FeedFilter = {},
  { enabled = true, order = {} }: { enabled?: boolean; order?: FeedOrder } = {},
) {
  return useInfiniteQuery({
    queryKey: feedQueryKey(filter, order),
    queryFn: ({ pageParam, signal }) =>
      readerApi.getFeed({ filter, order, cursor: pageParam, limit: FEED_PAGE_SIZE, signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    // Keep the old stories (and the filter bar above them) on screen while a new filter loads.
    placeholderData: keepPreviousData,
    enabled,
  });
}
