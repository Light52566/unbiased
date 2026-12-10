import { z } from '@hono/zod-openapi';
import {
  AXIS_IDS,
  FeedItemSchema as SharedFeedItemSchema,
  FilterSchema,
  type FeedItem,
  type Filter,
} from '@unbiased/shared';

import { globalScore, type BlendRow } from './blend.js';
import type { Sql } from './db.js';

export const FEED_DEFAULT_LIMIT = 20;
export const FEED_MAX_LIMIT = 100;

/**
 * The part of a Filter the feed supports today. Axis ranges need a choice of scorer
 * version and are left to a later issue; the type keeps them out of the SQL builder.
 */
export type FeedFilter = Omit<Filter, 'axisRanges'>;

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

/**
 * Turns query params into a FeedFilter, applying the shared Filter rules
 * (canonical codes, no empty lists, `from` not after `to`).
 */
export function feedFilterFromParams(
  params: Pick<FeedQueryParams, 'sourceIds' | 'countries' | 'languages' | 'from' | 'to'>,
) {
  const raw: Record<string, unknown> = {};
  const sourceIds = splitList(params.sourceIds);
  const countries = splitList(params.countries);
  const languages = splitList(params.languages);
  if (sourceIds) raw.sourceIds = sourceIds;
  if (countries) raw.countries = countries;
  if (languages) raw.languages = languages;
  if (params.from !== undefined || params.to !== undefined) {
    const dateRange: Record<string, string> = {};
    if (params.from !== undefined) dateRange.from = params.from;
    if (params.to !== undefined) dateRange.to = params.to;
    raw.dateRange = dateRange;
  }
  return FilterSchema.safeParse(raw);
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

/**
 * Latest blend row per (article, axis) for one page of articles, in a single query
 * (by created_at, as on GET /articles/{id}: blend versions carry a hash and do not sort).
 */
function readPageBlends(sql: Sql, ids: readonly string[]) {
  return sql<(BlendRow & { article_id: string })[]>`
    select distinct on (article_id, axis_id)
      article_id, axis_id, scorer_version, value, confidence, calibrated
    from article_scores
    where article_id = any(${ids}::uuid[]) and scorer_version like 'blend@%'
    order by article_id, axis_id, created_at desc, scorer_version desc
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
