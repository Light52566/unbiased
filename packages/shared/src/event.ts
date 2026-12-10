import { z } from 'zod';

/** A group of articles (in any language) covering the same real-world event. */
export const EventSummarySchema = z.object({
  id: z.uuid(),
  /** Null until the clusterer has named the event. */
  title: z.string().nullable(),
  /** Member articles that match the request's country and language filter. */
  articleCount: z.number().int().positive(),
  firstSeenAt: z.iso.datetime({ offset: true }),
  lastSeenAt: z.iso.datetime({ offset: true }),
});
export type EventSummary = z.infer<typeof EventSummarySchema>;

/** One page of `GET /events`: most recently seen first; `nextCursor` is null on the last page. */
export const EventPageSchema = z.object({
  items: z.array(EventSummarySchema),
  nextCursor: z.string().nullable(),
});
export type EventPage = z.infer<typeof EventPageSchema>;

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
