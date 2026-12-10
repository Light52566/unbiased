import { z } from 'zod';

import { ArticleSchema } from './article.ts';
import type { Filter } from './filter.ts';
import { FeedAxisScoreSchema } from './score.ts';

/** The filter `GET /feed` accepts as query params: every Filter field. */
export type FeedFilter = Filter;

/** Query param prefix for an axis range: `axis.economic=-0.5,0.25`. */
export const AXIS_PARAM_PREFIX = 'axis.';

/** A bound as the API parses it back to the same number; `-0` keeps its sign. */
const formatBound = (value: number | undefined) =>
  value === undefined ? '' : Object.is(value, -0) ? '-0' : String(value);

/** One feed article with its global score per axis (score fields null when unscored). */
export const FeedItemSchema = ArticleSchema.extend({
  /** One entry per axis, in the order of AXIS_IDS. */
  scores: z.array(FeedAxisScoreSchema),
});
export type FeedItem = z.infer<typeof FeedItemSchema>;

/** One page of `GET /feed`: newest first; `nextCursor` is null on the last page. */
export const FeedPageSchema = z.object({
  items: z.array(FeedItemSchema),
  nextCursor: z.string().nullable(),
});
export type FeedPage = z.infer<typeof FeedPageSchema>;

export interface FeedPageRequest {
  filter?: FeedFilter;
  /** `nextCursor` of the previous page; omit for the first page. */
  cursor?: string;
  limit?: number;
}

/**
 * Query string for `GET /feed`. Lists are comma-separated, as the API expects; each axis
 * range is `axis.<id>=min,max` with an open bound left empty.
 */
export function feedSearchParams({ filter = {}, cursor, limit }: FeedPageRequest) {
  const params = new URLSearchParams();
  if (filter.sourceIds) params.set('sourceIds', filter.sourceIds.join(','));
  if (filter.countries) params.set('countries', filter.countries.join(','));
  if (filter.languages) params.set('languages', filter.languages.join(','));
  if (filter.dateRange?.from) params.set('from', filter.dateRange.from);
  if (filter.dateRange?.to) params.set('to', filter.dateRange.to);
  if (filter.eventIds) params.set('eventIds', filter.eventIds.join(','));
  for (const range of filter.axisRanges ?? []) {
    params.set(
      `${AXIS_PARAM_PREFIX}${range.axis}`,
      `${formatBound(range.min)},${formatBound(range.max)}`,
    );
  }
  if (limit !== undefined) params.set('limit', String(limit));
  if (cursor !== undefined) params.set('cursor', cursor);
  return params;
}

/** Cache key for a feed query (e.g. TanStack Query). The same filter gives the same key. */
export const feedQueryKey = (filter: FeedFilter = {}) => ['feed', filter] as const;
