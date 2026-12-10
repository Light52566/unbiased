import { z } from 'zod';

import { ArticleSchema } from './article.ts';
import { AXIS_IDS, type AxisId } from './axis.ts';
import { FilterSchema, type Filter } from './filter.ts';
import { FeedAxisScoreSchema } from './score.ts';
import { SourceSchema } from './source.ts';

/** The filter `GET /feed` accepts as query params: every Filter field. */
export type FeedFilter = Filter;

/** Query param prefix for an axis range: `axis.economic=-0.5,0.25`. */
export const AXIS_PARAM_PREFIX = 'axis.';

/** A bound as the API parses it back to the same number; `-0` keeps its sign. */
const formatBound = (value: number | undefined) =>
  value === undefined ? '' : Object.is(value, -0) ? '-0' : String(value);

/** One feed article with its global score per axis (score fields null when unscored). */
export const FeedItemSchema = ArticleSchema.extend({
  /** The outlet that published it, so a feed card can name it. */
  source: SourceSchema.pick({ id: true, name: true, url: true }),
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
  if (filter.topics) params.set('topics', filter.topics.join(','));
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

/** The filter params of a `GET /feed` query string, one string per param. */
export type FeedFilterSearchParams = {
  sourceIds?: string;
  countries?: string;
  languages?: string;
  from?: string;
  to?: string;
  eventIds?: string;
  topics?: string;
} & { [K in `${typeof AXIS_PARAM_PREFIX}${AxisId}`]?: string };

const LIST_PARAMS = ['sourceIds', 'countries', 'languages', 'eventIds', 'topics'] as const;

const splitList = (value: string | undefined) =>
  value === undefined ? undefined : value.split(',').map((item) => item.trim());

/** A decimal number as `String(number)` writes it: no hex, no Infinity, no blanks. */
const NUMBER_PATTERN = /^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

/** `min,max` with either bound empty; undefined when the shape or a number is malformed. */
function parseBounds(value: string): { min?: number; max?: number } | undefined {
  const parts = value.split(',');
  if (parts.length !== 2) return undefined;
  const bounds: { min?: number; max?: number } = {};
  for (const [key, part] of [
    ['min', parts[0]!.trim()],
    ['max', parts[1]!.trim()],
  ] as const) {
    if (part === '') continue;
    if (!NUMBER_PATTERN.test(part)) return undefined;
    bounds[key] = Number(part);
  }
  return bounds;
}

const paramIssue = (key: string, message: string): z.core.$ZodIssue => ({
  code: 'custom',
  path: [key],
  message,
  input: undefined,
});

/**
 * The Filter in a `GET /feed` query string, the inverse of `feedSearchParams`. Applies the
 * shared Filter rules (canonical codes, no empty lists, `from` not after `to`, axis bounds in
 * -1..1 with min not above max). `queryKeys` are every key of the raw query string, so an
 * unknown `axis.<id>` is an error rather than silently ignored. It is required so a caller
 * cannot skip that check by accident; pass `[]` only where no axis param can occur.
 */
export function filterFromSearchParams(
  params: FeedFilterSearchParams,
  queryKeys: Iterable<string>,
): z.ZodSafeParseResult<Filter> {
  const raw: Record<string, unknown> = {};
  const issues: z.core.$ZodIssue[] = [];
  for (const key of LIST_PARAMS) {
    const list = splitList(params[key]);
    if (list) raw[key] = list;
  }
  if (params.from !== undefined || params.to !== undefined) {
    const dateRange: Record<string, string> = {};
    if (params.from !== undefined) dateRange.from = params.from;
    if (params.to !== undefined) dateRange.to = params.to;
    raw.dateRange = dateRange;
  }
  const axisRanges = [];
  for (const axis of AXIS_IDS) {
    const key = `${AXIS_PARAM_PREFIX}${axis}` as const;
    const value = params[key];
    if (value === undefined) continue;
    const bounds = parseBounds(value);
    if (bounds) axisRanges.push({ axis, ...bounds });
    else issues.push(paramIssue(key, 'Expected "min,max"; an empty bound is open'));
  }
  if (axisRanges.length > 0) raw.axisRanges = axisRanges;
  for (const key of queryKeys) {
    const axis = key.slice(AXIS_PARAM_PREFIX.length);
    if (key.startsWith(AXIS_PARAM_PREFIX) && !(AXIS_IDS as readonly string[]).includes(axis)) {
      issues.push(paramIssue(key, `Unknown axis; expected one of ${AXIS_IDS.join(', ')}`));
    }
  }
  const parsed = FilterSchema.safeParse(raw);
  if (issues.length === 0) return parsed;
  if (!parsed.success) issues.push(...parsed.error.issues);
  return { success: false, error: new z.ZodError(issues) as z.ZodError<Filter> };
}

/** Cache key for a feed query (e.g. TanStack Query). The same filter gives the same key. */
export const feedQueryKey = (filter: FeedFilter = {}) => ['feed', filter] as const;
