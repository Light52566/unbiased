import { skipToken, useQuery } from '@tanstack/react-query';
import { ApiError, articleQueryKey, type FeedFilter } from '@unbiased/shared';

import { readerApi } from '@/api/reader';
import { feedFilterFor } from '@/sources/prefs';
import { useDefaultSources } from '@/sources/useSources';

/** True when the API said the article does not exist. */
export function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

/** True when the reader's plan does not include the article's outlet. */
export function isPlanRequired(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'plan_required';
}

/**
 * The filter the feed uses, so the API can place the story against the reader's feed.
 * Undefined until the source choice and sources have loaded, or when the feed is not
 * narrowed to some sources (then there is nothing to add to the request).
 */
function useFeedFilter(): FeedFilter | undefined {
  const { ready, prefs, defaults, known } = useDefaultSources();
  if (!ready) return undefined;
  const sourceIds = feedFilterFor(prefs, defaults, known)?.sourceIds;
  return sourceIds?.length ? { sourceIds } : undefined;
}

/**
 * One article with its source. A 404 or an outlet outside the plan is final, so it is not retried.
 * With no id the query is skipped and stays pending; the caller shows not-found.
 * The story does not wait for the sources: it loads without a filter first, and once the
 * feed filter is known it is fetched again with it while the first result stays on screen.
 */
export function useArticle(id: string | undefined) {
  const filter = useFeedFilter();
  return useQuery({
    queryKey: articleQueryKey(id ?? '', filter),
    queryFn: id ? ({ signal }) => readerApi.getArticle(id, { filter, signal }) : skipToken,
    retry: (failureCount, error) =>
      !isNotFound(error) && !isPlanRequired(error) && failureCount < 1,
    // Keep showing the same story (never another one) while the filtered request runs.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === id ? previous : undefined,
  });
}
