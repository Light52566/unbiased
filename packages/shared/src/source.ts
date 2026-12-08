import { z } from 'zod';

import { CountryCodeSchema, LanguageTagSchema } from './common.ts';

/** A news outlet (or one language edition of it). */
export const SourceSchema = z.object({
  id: z.uuid(),
  name: z.string().min(1),
  url: z.url(),
  /** Country the outlet is based in or primarily covers. */
  country: CountryCodeSchema,
  /** Main publishing language of this edition. */
  language: LanguageTagSchema,
  /** Owner or owning group, when known. */
  ownership: z.string().min(1).nullable(),
  /** True for sources on the curated lists in data/sources/. */
  isCurated: z.boolean(),
});
export type Source = z.infer<typeof SourceSchema>;

/** Body of `POST /sources`: a feed or site URL plus the country it covers. */
export interface AddSourceRequest {
  url: string;
  country: string;
  /** Publishing language; the API falls back to the feed's declared language. */
  language?: string;
  /** Display name; the API falls back to the feed title. */
  name?: string;
}

/** Query of `GET /sources`. */
export interface SourceQuery {
  country?: string;
  language?: string;
}

/** Cache key for a `GET /sources` query. */
export const sourcesQueryKey = (query: SourceQuery = {}) => ['sources', query] as const;

/** Body of `GET /sources`. */
export const SourceListSchema = z.object({ sources: z.array(SourceSchema) });
