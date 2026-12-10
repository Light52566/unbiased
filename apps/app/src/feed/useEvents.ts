import { useInfiniteQuery } from '@tanstack/react-query';
import { eventsQueryKey, type EventPageRequest } from '@unbiased/shared';

import { api } from '@/api/client';

export const EVENTS_PAGE_SIZE = 20;

/**
 * Recent events (GET /events) for the given countries and languages, most recently seen
 * first, as pages; `fetchNextPage` follows `nextCursor`. Nothing loads while `enabled` is false.
 */
export function useEvents(
  { countries, languages }: Pick<EventPageRequest, 'countries' | 'languages'>,
  { enabled = true }: { enabled?: boolean } = {},
) {
  const request = { countries, languages, limit: EVENTS_PAGE_SIZE };
  return useInfiniteQuery({
    queryKey: eventsQueryKey(JSON.parse(JSON.stringify(request)) as typeof request),
    queryFn: ({ pageParam, signal }) => api.getEvents({ ...request, cursor: pageParam, signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    staleTime: 5 * 60 * 1000,
    enabled,
  });
}
