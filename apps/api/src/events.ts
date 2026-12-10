import { z } from '@hono/zod-openapi';
import { EventSummarySchema as SharedEventSummarySchema, type EventPage } from '@unbiased/shared';

import type { Sql } from './db.js';
import { encodeCursor, FeedQuerySchema, feedConditions, type FeedCursor } from './feed.js';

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
