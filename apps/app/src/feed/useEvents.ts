import { useInfiniteQuery } from '@tanstack/react-query';
import { eventsQueryKey, type EventPageRequest } from '@unbiased/shared';

import { readerApi } from '@/api/reader';

export const EVENTS_PAGE_SIZE = 20;
/** Events the filter sheet shows before "More events". */
export const FILTER_EVENTS_PAGE_SIZE = 5;

/**
 * Recent events (GET /events) for the given countries and languages, most recently seen
 * first, as pages of `pageSize`; `fetchNextPage` follows `nextCursor`. Nothing loads while
 * `enabled` is false.
 */
export function useEvents(
  { countries, languages }: Pick<EventPageRequest, 'countries' | 'languages'>,
  { enabled = true, pageSize = EVENTS_PAGE_SIZE }: { enabled?: boolean; pageSize?: number } = {},
) {
  const request = { countries, languages, limit: pageSize };
  return useInfiniteQuery({
    queryKey: eventsQueryKey(JSON.parse(JSON.stringify(request)) as typeof request),
    queryFn: ({ pageParam, signal }) =>
      readerApi.getEvents({ ...request, cursor: pageParam, signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    staleTime: 5 * 60 * 1000,
    enabled,
  });
}
