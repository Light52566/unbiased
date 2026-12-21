import { z } from 'zod';

import { AxisIdSchema } from './axis.ts';
import { FeedItemSchema } from './feed.ts';

/** A group of articles (in any language) covering the same real-world event. */
const EventBaseSchema = z.object({
  id: z.uuid(),
  /** Null until the clusterer has named the event. */
  title: z.string().nullable(),
  /** Member articles that match the request's country and language filter. */
  articleCount: z.number().int().positive(),
  firstSeenAt: z.iso.datetime({ offset: true }),
  lastSeenAt: z.iso.datetime({ offset: true }),
});

/** One item of `GET /events`. */
export const EventSummarySchema = EventBaseSchema.extend({
  /** Distinct outlets of the articles counted in `articleCount`. */
  sourceCount: z.number().int().positive(),
});
export type EventSummary = z.infer<typeof EventSummarySchema>;

/** One page of `GET /events`: most recently seen first; `nextCursor` is null on the last page. */
export const EventPageSchema = z.object({
  items: z.array(EventSummarySchema),
  nextCursor: z.string().nullable(),
});
export type EventPage = z.infer<typeof EventPageSchema>;

/** Number of equal-width bins from -1 to 1 that a spread counts articles in. */
export const SPREAD_BINS = 5;

/** A side is a blindspot when it holds under this share of an axis's scored coverage. */
export const BLINDSPOT_SHARE = 0.1;

/**
 * Fewest scored articles an axis needs before it can have a blindspot. Below this a side
 * holds 0% by chance alone (one or two articles always leave a side empty).
 */
export const BLINDSPOT_MIN_SCORED = 5;

/** How an event's member articles spread over one axis. */
export const EventAxisSpreadSchema = z.object({
  axis: AxisIdSchema,
  /** Member articles with a score on this axis. */
  scoredCount: z.number().int().nonnegative(),
  /**
   * Share of the scored articles in each fifth of the axis, from -1 to 1. Each fifth holds
   * [low, high) and the last one also holds 1. All 0 when nothing is scored.
   */
  shares: z.array(z.number().min(0).max(1)).length(SPREAD_BINS),
  /**
   * The side (its two outer fifths: below -0.2 or from 0.2 up) holding under 10% of the
   * scored articles, `both` when coverage sits in the centre fifth; null when neither side
   * does, or fewer than BLINDSPOT_MIN_SCORED (5) articles are scored on this axis.
   */
  blindspot: z.enum(['negative', 'positive', 'both']).nullable(),
});
export type EventAxisSpread = z.infer<typeof EventAxisSpreadSchema>;

/** One event with a page of its member articles and its coverage spread, for the event view. */
export const EventDetailSchema = EventBaseSchema.extend({
  /** Every member article; 0 for an event the clusterer has emptied. */
  articleCount: z.number().int().nonnegative(),
  /** Of those, the articles left out of `articles` because the reader's plan lacks the outlet. */
  lockedArticleCount: z.number().int().nonnegative().optional(),
  /** One page of member articles, newest first, each with its outlet and global score per axis. */
  articles: z.array(FeedItemSchema),
  /** Cursor for the next page of `articles`; null on the last page. */
  nextCursor: z.string().nullable(),
  /** One entry per axis, in the order of AXIS_IDS, over every member article (not one page). */
  spread: z.array(EventAxisSpreadSchema),
  /** True when any axis has a blindspot (so never below BLINDSPOT_MIN_SCORED on every axis). */
  blindspot: z.boolean(),
});
export type EventDetail = z.infer<typeof EventDetailSchema>;

export interface EventPageRequest {
  /** Only events with an article for one of these countries / in one of these languages. */
  countries?: string[];
  languages?: string[];
  cursor?: string;
  limit?: number;
}

/** Query string for `GET /events`; lists are comma-separated as on `GET /feed`. */
export function eventSearchParams({ countries, languages, cursor, limit }: EventPageRequest) {
  const params = new URLSearchParams();
  if (countries?.length) params.set('countries', countries.join(','));
  if (languages?.length) params.set('languages', languages.join(','));
  if (limit !== undefined) params.set('limit', String(limit));
  if (cursor !== undefined) params.set('cursor', cursor);
  return params;
}

export const eventsQueryKey = (request: Omit<EventPageRequest, 'cursor'> = {}) =>
  ['events', request] as const;

/** Paging for the member articles of `GET /events/{id}`, and the reader's languages. */
export interface EventArticlesRequest {
  /**
   * Languages the reader prefers for the title when the event has none of its own.
   * Picks the fallback title only; it does not filter the articles.
   */
  languages?: string[];
  cursor?: string;
  limit?: number;
}

/** Query string for `GET /events/{id}`; `languages` is comma-separated as on `GET /events`. */
export function eventArticlesSearchParams({ languages, cursor, limit }: EventArticlesRequest) {
  const params = new URLSearchParams();
  if (languages?.length) params.set('languages', languages.join(','));
  if (limit !== undefined) params.set('limit', String(limit));
  if (cursor !== undefined) params.set('cursor', cursor);
  return params;
}

/**
 * TanStack Query key for one event (`GET /events/{id}`). The languages are part of it, as
 * they can change the title; `['event', id]` still matches every variant as a prefix.
 */
export const eventQueryKey = (id: string, languages?: readonly string[]) =>
  languages?.length
    ? (['event', id, { languages: [...languages] }] as const)
    : (['event', id] as const);
