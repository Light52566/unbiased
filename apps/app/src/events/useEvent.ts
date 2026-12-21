import { skipToken, useInfiniteQuery, type InfiniteData } from '@tanstack/react-query';
import { eventQueryKey, type EventDetail } from '@unbiased/shared';

import { readerApi } from '@/api/reader';
import { eventScope } from '@/events/compare';
import { feedFilterFor, pickerSources } from '@/sources/prefs';
import { useDefaultSources } from '@/sources/useSources';
import { isNotFound } from '@/story/useArticle';

export const EVENT_ARTICLES_PAGE_SIZE = 50;

/**
 * Pages of one event joined into one detail. The event's own facts (title, articleCount,
 * spread, blindspot) come from the first page, so they stay the same while more articles load.
 */
export function mergeEventPages(data: InfiniteData<EventDetail>): EventDetail {
  const [first, ...rest] = data.pages as [EventDetail, ...EventDetail[]];
  if (rest.length === 0) return first;
  return {
    ...first,
    articles: data.pages.flatMap((page) => page.articles),
    nextCursor: rest[rest.length - 1]!.nextCursor,
  };
}

/**
 * The languages of the reader's sources, as the Events tab scopes its list by. Undefined
 * until the source choice and sources have loaded, or when the reader has not narrowed
 * their sources (then the API picks the overall best title).
 */
function useReaderLanguages(): string[] | undefined {
  const { ready, prefs, defaults, known, sources } = useDefaultSources();
  if (!ready) return undefined;
  const sourceIds = feedFilterFor(prefs, defaults, known)?.sourceIds;
  const { languages } = eventScope(pickerSources(sources.data ?? [], prefs), sourceIds);
  return languages?.length ? languages : undefined;
}

/**
 * One event with its member articles and coverage spread (GET /events/{id}), paged:
 * `fetchNextPage` follows `nextCursor` and `data.articles` holds every page loaded so far.
 * The reader's languages go along so an untitled event gets a title in one of them; they
 * never change which articles come back. The event does not wait for the sources: it loads
 * without languages first and, once they are known, again with them while the first result
 * stays on screen. A 404 is final, so it is not retried. With no id the query is skipped;
 * the caller shows not-found.
 */
export function useEvent(id: string | undefined) {
  const languages = useReaderLanguages();
  return useInfiniteQuery({
    queryKey: eventQueryKey(id ?? '', languages),
    queryFn: id
      ? ({ pageParam, signal }) =>
          readerApi.getEvent(id, {
            languages,
            limit: EVENT_ARTICLES_PAGE_SIZE,
            cursor: pageParam,
            signal,
          })
      : skipToken,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    select: mergeEventPages,
    retry: (failureCount, error) => !isNotFound(error) && failureCount < 1,
    staleTime: 5 * 60 * 1000,
    // Keep showing the same event (never another one) while the request with languages runs.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === id ? previous : undefined,
  });
}
