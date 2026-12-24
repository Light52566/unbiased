import { z } from '@hono/zod-openapi';
import {
  AXIS_IDS,
  coverageSpread,
  EventAxisSpreadSchema as SharedEventAxisSpreadSchema,
  EventDetailSchema as SharedEventDetailSchema,
  EventSummarySchema as SharedEventSummarySchema,
  type EventDetail,
  type EventPage,
} from '@unbiased/shared';

import { globalScore } from './blend.js';
import type { Queryable, Sql } from './db.js';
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
import { outletCondition, type OutletAccess } from './plans/outlets.js';

export const EVENTS_DEFAULT_LIMIT = 20;

/** GET /events lists an event only when this many distinct outlets cover it. */
export const EVENT_MIN_SOURCES = 2;

/** GET /events lists an event only when it got a new story in this many days. */
export const EVENT_LIST_WINDOW_DAYS = 3;

export interface EventQuery {
  countries?: string[];
  languages?: string[];
  limit: number;
  /** Position after the last event of a page: `publishedAt` holds its last_seen_at. */
  cursor?: FeedCursor;
  /** Only events one of these outlets covers; the counts still cover all. */
  outlets?: OutletAccess;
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

/**
 * The event's stored title or, while none is set, a representative member's title: the one
 * most similar to the event, then the earliest published. A member in `languages` wins first,
 * so a reader filtering on Turkish sees a Turkish title when the event has one.
 */
function eventTitle(sql: Queryable, languages: string[] | undefined) {
  const preferred = languages ? sql`(ta.language = any(${languages}::text[])) desc,` : sql``;
  return sql`coalesce(e.title, (
    select ta.title from event_articles tea
    join articles ta on ta.id = tea.article_id
    where tea.event_id = e.id
    order by ${preferred} tea.similarity desc nulls last, ta.published_at asc nulls last, ta.id
    limit 1
  ))`;
}

interface EventRow {
  id: string;
  title: string | null;
  article_count: number;
  source_count: number;
  first_seen_at: Date;
  last_seen_at: Date;
  cursor_at: string;
}

/**
 * Events backed by Postgres: those seen in the last EVENT_LIST_WINDOW_DAYS whose articles
 * matching the country and language filter come from at least EVENT_MIN_SOURCES outlets,
 * most recently seen first, keyset paging on (last_seen_at, id). Counts cover every member
 * that matches the filter, not only the recent ones.
 */
export function makeListEvents(sql: Sql): ListEvents {
  return async ({ countries, languages, limit, cursor, outlets }) => {
    const conditions = [
      sql`e.last_seen_at >= now() - make_interval(days => ${EVENT_LIST_WINDOW_DAYS}::int)`,
      ...feedConditions(sql, { countries, languages }),
    ];
    if (cursor) {
      conditions.push(
        sql`(e.last_seen_at, e.id) < (${cursor.publishedAt}::timestamptz, ${cursor.id}::uuid)`,
      );
    }
    const rows = await sql<EventRow[]>`
      select e.id, ${eventTitle(sql, languages)} as title, count(*)::int as article_count,
        count(distinct a.source_id)::int as source_count, e.first_seen_at, e.last_seen_at,
        to_char(e.last_seen_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
      from events e
      join event_articles ea on ea.event_id = e.id
      join articles a on a.id = ea.article_id
      join sources s on s.id = a.source_id
      where ${sql` and `.join(conditions)}
      group by e.id
      having count(distinct a.source_id) >= ${EVENT_MIN_SOURCES}::int
        and bool_or(${outletCondition(sql, outlets)})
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
        sourceCount: row.source_count,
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

export const EVENT_ARTICLES_DEFAULT_LIMIT = 50;

export interface EventArticlesQuery {
  /** Languages the reader prefers for the fallback title; members are not filtered. */
  languages?: string[];
  limit: number;
  /** Position after the last article of a page, as on GET /feed. */
  cursor?: FeedCursor;
  /** Page only articles from these outlets; counts and spread still cover all. */
  outlets?: OutletAccess;
}

/** An event the nightly merge absorbed: `movedTo` is the id of the event that survives. */
export interface EventMoved {
  movedTo: string;
}

/**
 * Reads one event with a page of its member articles and the spread over all of them;
 * `{ movedTo }` when the event was merged into another, undefined when no event has this id.
 */
export type GetEvent = (
  id: string,
  query: EventArticlesQuery,
) => Promise<EventDetail | EventMoved | undefined>;

export const EventParamsSchema = z.object({
  id: z.uuid().openapi({
    param: { name: 'id', in: 'path' },
    example: '3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c',
  }),
});

/** Paging for the member articles: same limit/cursor params as GET /feed, larger default. */
export const EventArticlesQuerySchema = FeedQuerySchema.pick({ limit: true, cursor: true }).extend({
  languages: FeedQuerySchema.shape.languages.openapi({
    description:
      'BCP 47 languages the reader prefers for the title when the event has none of its own: ' +
      'a member article in one of them gives it. Does not filter the articles. Comma-separated.',
  }),
  limit: FeedQuerySchema.shape.limit.default(EVENT_ARTICLES_DEFAULT_LIMIT),
});

export const EventAxisSpreadSchema = SharedEventAxisSpreadSchema.openapi('EventAxisSpread');

export const EventDetailSchema = SharedEventDetailSchema.extend({
  articles: z.array(FeedItemSchema),
  nextCursor: z
    .string()
    .nullable()
    .openapi({ description: 'Pass as `cursor` for the next page of `articles`; null on the last' }),
  spread: z.array(EventAxisSpreadSchema),
}).openapi('EventDetail');

interface EventHeadRow {
  id: string;
  title: string | null;
  first_seen_at: Date;
  last_seen_at: Date;
}

interface EventArticleRow extends ArticleSourceRow {
  cursor_at: string;
}

/**
 * Event lookup backed by Postgres: one page of member articles (newest first, keyset paging
 * on (published_at, id)) with their outlet and latest global score per axis, and the coverage
 * spread over every member article, whatever the page.
 */
export function makeGetEvent(sql: Sql): GetEvent {
  // One snapshot for every read: the clusterer may change membership between statements,
  // and articleCount, spread and the page must all describe the same members.
  return (id, query) =>
    sql.begin('read only isolation level repeatable read', (tx) => readEvent(tx, id, query));
}

async function readEvent(
  sql: Queryable,
  id: string,
  { languages, limit, cursor, outlets }: EventArticlesQuery,
): Promise<EventDetail | EventMoved | undefined> {
  const [event] = await sql<EventHeadRow[]>`
      select e.id, ${eventTitle(sql, languages)} as title, e.first_seen_at, e.last_seen_at
      from events e where e.id = ${id}::uuid
    `;
  if (!event) {
    // The worker collapses merge chains when it writes, so one hop reaches the final event.
    const [redirect] = await sql<{ to_event_id: string }[]>`
        select to_event_id from event_redirects where from_event_id = ${id}::uuid
      `;
    return redirect ? { movedTo: redirect.to_event_id } : undefined;
  }
  const members = await sql<{ article_id: string; allowed: boolean }[]>`
        select ea.article_id, ${outletCondition(sql, outlets)} as allowed
        from event_articles ea
        join articles a on a.id = ea.article_id
        join sources s on s.id = a.source_id
        where ea.event_id = ${id}::uuid
      `;
  const memberIds = members.map((row) => row.article_id);
  // Latest blends of every member: the spread covers the whole event, not this page.
  const blends = memberIds.length > 0 ? await readPageBlends(sql, memberIds) : [];
  const after = cursor
    ? sql`and (a.published_at, a.id) < (${cursor.publishedAt}::timestamptz, ${cursor.id}::uuid)`
    : sql``;
  // One extra row tells us whether another page exists.
  const rows = await sql<EventArticleRow[]>`
      select a.id, a.source_id, a.url, a.title, a.summary, a.language, a.country, a.published_at,
        a.unscored_topic, s.name as source_name, s.url as source_url,
        to_char(a.published_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
      from event_articles ea
      join articles a on a.id = ea.article_id
      join sources s on s.id = a.source_id
      where ea.event_id = ${id}::uuid ${after}
        and ${outletCondition(sql, outlets)}
      order by a.published_at desc, a.id desc
      limit ${limit + 1}
    `;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  // Grouped by article so large events are not scanned once per member.
  const byArticle = new Map<string, (typeof blends)[number][]>();
  for (const blend of blends) {
    const own = byArticle.get(blend.article_id);
    if (own) own.push(blend);
    else byArticle.set(blend.article_id, [blend]);
  }
  const blendsOf = (articleId: string) => byArticle.get(articleId) ?? [];
  const spread = coverageSpread(
    memberIds.map((articleId) => {
      const own = blendsOf(articleId);
      return {
        scores: AXIS_IDS.map((axis) =>
          globalScore(
            axis,
            own.find((b) => b.axis_id === axis),
          ),
        ),
      };
    }),
  );
  return {
    id: event.id,
    title: event.title,
    articleCount: memberIds.length,
    lockedArticleCount: members.filter((row) => !row.allowed).length,
    firstSeenAt: event.first_seen_at.toISOString(),
    lastSeenAt: event.last_seen_at.toISOString(),
    articles: page.map((row) => toFeedItem(row, blendsOf(row.id))),
    nextCursor:
      rows.length > limit && last
        ? encodeCursor({ publishedAt: last.cursor_at, id: last.id })
        : null,
    spread,
    blindspot: spread.some((axis) => axis.blindspot !== null),
  };
}
