import { z } from '@hono/zod-openapi';
import {
  EventAxisSpreadSchema as SharedEventAxisSpreadSchema,
  EventDetailSchema as SharedEventDetailSchema,
  EventSummarySchema as SharedEventSummarySchema,
  type EventDetail,
  type EventPage,
} from '@unbiased/shared';

import type { Sql } from './db.js';
import {
  encodeCursor,
  FeedItemSchema,
  FeedQuerySchema,
  feedConditions,
  readPageBlends,
  toFeedItem,
  type ArticleSourceRow,
  type FeedCursor,
} from './feed.js';
import { coverageSpread } from './spread.js';

export const EVENTS_DEFAULT_LIMIT = 20;

export interface EventQuery {
  countries?: string[];
  languages?: string[];
  limit: number;
  /** Position after the last event of a page: `publishedAt` holds its last_seen_at. */
  cursor?: FeedCursor;
}

export type { EventPage };

export type ListEvents = (query: EventQuery) => Promise<EventPage>;

/** Same country/language/limit/cursor params as GET /feed. */
export const EventQuerySchema = FeedQuerySchema.pick({
  countries: true,
  languages: true,
  limit: true,
  cursor: true,
}).extend({
  limit: FeedQuerySchema.shape.limit.default(EVENTS_DEFAULT_LIMIT),
});

export const EventSummarySchema = SharedEventSummarySchema.openapi('EventSummary');

export const EventPageSchema = z
  .object({
    items: z.array(EventSummarySchema).openapi({ description: 'Most recently seen first' }),
    nextCursor: z.string().nullable().openapi({ description: 'null on the last page' }),
  })
  .openapi('EventPage');

interface EventRow {
  id: string;
  title: string | null;
  article_count: number;
  first_seen_at: Date;
  last_seen_at: Date;
  cursor_at: string;
}

/**
 * Events backed by Postgres: those with at least one article matching the country and
 * language filter, most recently seen first, keyset paging on (last_seen_at, id).
 */
export function makeListEvents(sql: Sql): ListEvents {
  return async ({ countries, languages, limit, cursor }) => {
    const conditions = [sql`true`, ...feedConditions(sql, { countries, languages })];
    if (cursor) {
      conditions.push(
        sql`(e.last_seen_at, e.id) < (${cursor.publishedAt}::timestamptz, ${cursor.id}::uuid)`,
      );
    }
    const rows = await sql<EventRow[]>`
      select e.id, e.title, count(*)::int as article_count, e.first_seen_at, e.last_seen_at,
        to_char(e.last_seen_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
      from events e
      join event_articles ea on ea.event_id = e.id
      join articles a on a.id = ea.article_id
      where ${sql` and `.join(conditions)}
      group by e.id
      order by e.last_seen_at desc, e.id desc
      limit ${limit + 1}
    `;
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map((row) => ({
        id: row.id,
        title: row.title,
        articleCount: row.article_count,
        firstSeenAt: row.first_seen_at.toISOString(),
        lastSeenAt: row.last_seen_at.toISOString(),
      })),
      nextCursor:
        rows.length > limit && last
          ? encodeCursor({ publishedAt: last.cursor_at, id: last.id })
          : null,
    };
  };
}

export type { EventDetail };

/** Reads one event with its member articles and spread; undefined when no event has this id. */
export type GetEvent = (id: string) => Promise<EventDetail | undefined>;

export const EventParamsSchema = z.object({
  id: z.uuid().openapi({
    param: { name: 'id', in: 'path' },
    example: '3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c',
  }),
});

export const EventAxisSpreadSchema = SharedEventAxisSpreadSchema.openapi('EventAxisSpread');

export const EventDetailSchema = SharedEventDetailSchema.extend({
  articles: z.array(FeedItemSchema),
  spread: z.array(EventAxisSpreadSchema),
}).openapi('EventDetail');

interface EventHeadRow {
  id: string;
  title: string | null;
  first_seen_at: Date;
  last_seen_at: Date;
}

/**
 * Event lookup backed by Postgres: every member article (newest first) with its outlet and
 * latest global score per axis, and the coverage spread computed from those scores.
 */
export function makeGetEvent(sql: Sql): GetEvent {
  return async (id) => {
    const [event] = await sql<EventHeadRow[]>`
      select id, title, first_seen_at, last_seen_at from events where id = ${id}::uuid
    `;
    if (!event) return undefined;
    const rows = await sql<ArticleSourceRow[]>`
      select a.id, a.source_id, a.url, a.title, a.summary, a.language, a.country, a.published_at,
        s.name as source_name, s.url as source_url
      from event_articles ea
      join articles a on a.id = ea.article_id
      join sources s on s.id = a.source_id
      where ea.event_id = ${id}::uuid
      order by a.published_at desc, a.id desc
    `;
    const blends =
      rows.length > 0
        ? await readPageBlends(
            sql,
            rows.map((row) => row.id),
          )
        : [];
    const articles = rows.map((row) => toFeedItem(row, blends));
    const spread = coverageSpread(articles);
    return {
      id: event.id,
      title: event.title,
      articleCount: articles.length,
      firstSeenAt: event.first_seen_at.toISOString(),
      lastSeenAt: event.last_seen_at.toISOString(),
      articles,
      spread,
      blindspot: spread.some((axis) => axis.blindspot !== null),
    };
  };
}
