import { z } from '@hono/zod-openapi';
import {
  AXIS_IDS,
  AXIS_PARAM_PREFIX,
  FeedItemSchema as SharedFeedItemSchema,
  FilterSchema,
  type AxisId,
  type AxisRange,
  type FeedFilter,
  type FeedItem,
} from '@unbiased/shared';

import { globalScore, latestBlends, type BlendRow } from './blend.js';
import type { Sql } from './db.js';

export const FEED_DEFAULT_LIMIT = 20;
export const FEED_MAX_LIMIT = 100;

/** Every Filter field is a GET /feed query param; the type lives in @unbiased/shared. */
export type { FeedFilter };

/** Position after the last item of a page: newest first, ties broken by id. */
export interface FeedCursor {
  /** UTC timestamp with microseconds, exactly as stored, so no row is skipped or repeated. */
  publishedAt: string;
  id: string;
}

export interface FeedQuery {
  filter: FeedFilter;
  limit: number;
  cursor?: FeedCursor;
}

export interface FeedPage {
  items: FeedItem[];
  /** Opaque cursor for the next page; null on the last page. */
  nextCursor: string | null;
}

export type ListFeed = (query: FeedQuery) => Promise<FeedPage>;

const CursorSchema = z.tuple([z.iso.datetime({ offset: true }), z.uuid()]);

export function encodeCursor(cursor: FeedCursor): string {
  return Buffer.from(JSON.stringify([cursor.publishedAt, cursor.id])).toString('base64url');
}

/** Returns undefined for anything that is not a cursor this API issued. */
export function decodeCursor(value: string): FeedCursor | undefined {
  try {
    const json: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    const parsed = CursorSchema.safeParse(json);
    if (!parsed.success) return undefined;
    const [publishedAt, id] = parsed.data;
    return { publishedAt, id };
  } catch {
    return undefined;
  }
}

const listParam = (description: string, example: string) =>
  z
    .string()
    .optional()
    .openapi({ description: `${description} Comma-separated.`, example });

type AxisParamKey = `${typeof AXIS_PARAM_PREFIX}${AxisId}`;

const axisParamKey = (axis: AxisId): AxisParamKey => `${AXIS_PARAM_PREFIX}${axis}`;

/** One `axis.<id>=min,max` param per axis. */
function axisParams() {
  return Object.fromEntries(
    AXIS_IDS.map((axis) => [
      axisParamKey(axis),
      z
        .string()
        .optional()
        .openapi({
          description:
            `Only articles whose latest score on \`${axis}\` is in [min, max], given as ` +
            '`min,max` with each bound from -1 to 1. Leave a bound empty to keep it open ' +
            '(`-0.5,` or `,0.25`); `,` keeps every article scored on the axis.',
          example: '-0.5,0.25',
        }),
    ]),
  ) as Record<AxisParamKey, z.ZodOptional<z.ZodString>>;
}

export const FeedQuerySchema = z.object({
  sourceIds: listParam(
    'Only articles from these source ids.',
    '0b6f0d6e-1c1a-4a57-9a4e-6f4f0f0d2a10',
  ),
  countries: listParam('Only articles published for these ISO 3166-1 alpha-2 countries.', 'US,TR'),
  languages: listParam('Only articles written in these BCP 47 languages.', 'en,tr'),
  from: z.string().optional().openapi({
    description: 'Only articles published at or after this ISO 8601 time (with offset).',
    example: '2026-12-01T00:00:00Z',
  }),
  to: z.string().optional().openapi({
    description: 'Only articles published at or before this ISO 8601 time (with offset).',
    example: '2026-12-08T00:00:00+03:00',
  }),
  eventIds: listParam(
    'Only articles in at least one of these event ids.',
    '3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c',
  ),
  ...axisParams(),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(FEED_MAX_LIMIT)
    .default(FEED_DEFAULT_LIMIT)
    .openapi({ description: `Page size, 1 to ${FEED_MAX_LIMIT}.`, example: FEED_DEFAULT_LIMIT }),
  cursor: z
    .string()
    .optional()
    .openapi({ description: '`nextCursor` from the previous page. Omit for the first page.' }),
});
export type FeedQueryParams = z.infer<typeof FeedQuerySchema>;

export const FeedItemSchema = SharedFeedItemSchema.openapi('FeedItem', {
  description:
    'An article with its global (blended) score on every axis, in AXIS_IDS order. Score ' +
    'fields are null on axes the article has no score for. Relative scores are only on ' +
    'GET /articles/{id}.',
});

export const FeedPageSchema = z
  .object({
    items: z.array(FeedItemSchema).openapi({ description: 'Newest first' }),
    nextCursor: z.string().nullable().openapi({ description: 'null on the last page' }),
  })
  .openapi('FeedPage');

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

/** The filter params of GET /feed (and GET /articles/{id}). */
export type FeedFilterParams = Omit<FeedQueryParams, 'limit' | 'cursor'>;

/**
 * Turns query params into a FeedFilter, applying the shared Filter rules (canonical codes,
 * no empty lists, `from` not after `to`, axis bounds in -1..1 with min not above max).
 * `queryKeys` are every key of the raw query string, so an unknown `axis.<id>` is an error
 * rather than silently ignored.
 */
export function feedFilterFromParams(params: FeedFilterParams, queryKeys: Iterable<string> = []) {
  const raw: Record<string, unknown> = {};
  const issues: z.core.$ZodIssue[] = [];
  const sourceIds = splitList(params.sourceIds);
  const countries = splitList(params.countries);
  const languages = splitList(params.languages);
  const eventIds = splitList(params.eventIds);
  if (sourceIds) raw.sourceIds = sourceIds;
  if (countries) raw.countries = countries;
  if (languages) raw.languages = languages;
  if (eventIds) raw.eventIds = eventIds;
  if (params.from !== undefined || params.to !== undefined) {
    const dateRange: Record<string, string> = {};
    if (params.from !== undefined) dateRange.from = params.from;
    if (params.to !== undefined) dateRange.to = params.to;
    raw.dateRange = dateRange;
  }
  const axisRanges = [];
  for (const axis of AXIS_IDS) {
    const value = params[axisParamKey(axis)];
    if (value === undefined) continue;
    const bounds = parseBounds(value);
    if (bounds) axisRanges.push({ axis, ...bounds });
    else issues.push(paramIssue(axisParamKey(axis), 'Expected "min,max"; an empty bound is open'));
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
  return { success: false as const, error: new z.ZodError(issues) };
}

const paramIssue = (key: string, message: string): z.core.$ZodIssue => ({
  code: 'custom',
  path: [key],
  message,
  input: undefined,
});

/** Smallest positive normal float4; Postgres rejects real literals that underflow below it. */
const FLOAT4_MIN_NORMAL = 1.1754943508222875e-38;

/**
 * A bound as the float4 it compares against: rounded like the stored score, and 0 when it
 * would underflow (`'-5e-324'::real` is an error, not 0).
 */
export function realBound(value: number): number {
  const rounded = Math.fround(value);
  return Math.abs(rounded) < FLOAT4_MIN_NORMAL ? 0 : rounded;
}

/**
 * The article (alias `a`) has a latest blend on `range.axis` inside [min, max]. Bounds are
 * cast to real, the column's type, so a score stored as 0.1 matches `max: 0.1`.
 */
function axisRangeCondition(sql: Sql, range: AxisRange) {
  const bounds = [sql`true`];
  if (range.min !== undefined) bounds.push(sql`b.value >= ${realBound(range.min)}::real`);
  if (range.max !== undefined) bounds.push(sql`b.value <= ${realBound(range.max)}::real`);
  const latest = latestBlends(sql, sql`article_id = a.id and axis_id = ${range.axis}`);
  return sql`exists (select 1 from (${latest}) b where ${sql` and `.join(bounds)})`;
}

/** SQL conditions for a FeedFilter (and cursor), ANDed together by the caller. */
export function feedConditions(sql: Sql, filter: FeedFilter, cursor?: FeedCursor) {
  const conditions = [];
  if (filter.sourceIds) conditions.push(sql`a.source_id = any(${filter.sourceIds}::uuid[])`);
  if (filter.countries) conditions.push(sql`a.country = any(${filter.countries}::text[])`);
  if (filter.languages) conditions.push(sql`a.language = any(${filter.languages}::text[])`);
  if (filter.dateRange?.from) {
    conditions.push(sql`a.published_at >= ${filter.dateRange.from}::timestamptz`);
  }
  if (filter.dateRange?.to) {
    conditions.push(sql`a.published_at <= ${filter.dateRange.to}::timestamptz`);
  }
  if (filter.eventIds) {
    conditions.push(sql`exists (select 1 from event_articles ea
      where ea.article_id = a.id and ea.event_id = any(${filter.eventIds}::uuid[]))`);
  }
  for (const range of filter.axisRanges ?? []) conditions.push(axisRangeCondition(sql, range));
  if (cursor) {
    conditions.push(
      sql`(a.published_at, a.id) < (${cursor.publishedAt}::timestamptz, ${cursor.id}::uuid)`,
    );
  }
  return conditions;
}

interface FeedRow {
  id: string;
  source_id: string;
  url: string;
  title: string;
  summary: string | null;
  language: string;
  country: string;
  published_at: Date;
  cursor_at: string;
}

/** Latest blend row per (article, axis) for one page of articles, in a single query. */
function readPageBlends(sql: Sql, ids: readonly string[]) {
  return sql<(BlendRow & { article_id: string })[]>`
    select article_id, axis_id, scorer_version, value, confidence, calibrated
    from (${latestBlends(sql, sql`article_id = any(${ids}::uuid[])`)}) b
  `;
}

/** Feed backed by Postgres: newest first, keyset paging on (published_at, id). */
export function makeListFeed(sql: Sql): ListFeed {
  return async ({ filter, limit, cursor }) => {
    const where = sql` and `.join([sql`true`, ...feedConditions(sql, filter, cursor)]);
    // One extra row tells us whether another page exists.
    const rows = await sql<FeedRow[]>`
      select a.id, a.source_id, a.url, a.title, a.summary, a.language, a.country, a.published_at,
        to_char(a.published_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
      from articles a
      where ${where}
      order by a.published_at desc, a.id desc
      limit ${limit + 1}
    `;
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const blends =
      page.length > 0
        ? await readPageBlends(
            sql,
            page.map((row) => row.id),
          )
        : [];
    return {
      items: page.map((row) => ({
        id: row.id,
        sourceId: row.source_id,
        url: row.url,
        title: row.title,
        summary: row.summary,
        language: row.language,
        country: row.country,
        publishedAt: row.published_at.toISOString(),
        scores: AXIS_IDS.map((axis) =>
          globalScore(
            axis,
            blends.find((b) => b.article_id === row.id && b.axis_id === axis),
          ),
        ),
      })),
      nextCursor:
        rows.length > limit && last
          ? encodeCursor({ publishedAt: last.cursor_at, id: last.id })
          : null,
    };
  };
}
