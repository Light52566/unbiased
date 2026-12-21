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
  /** True when the plan of the reader who asked does not include this outlet. */
  locked: z.boolean().optional(),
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

/**
 * Every `error` code the `/sources` routes answer with. Clients can switch on these;
 * e.g. `rate_limited` (429) means wait for `Retry-After`, `discovery_timeout` (504) means retry.
 */
export const SOURCE_ERROR_CODES = [
  // 400
  'invalid_request',
  // 401: adding a source needs an account
  'account_required',
  // 403: every slot for own sources in the reader's plan is taken
  'plan_limit_reached',
  // 422: the URL was refused or could not be fetched
  'invalid_url',
  'blocked_address',
  'too_large',
  'timeout',
  'too_many_redirects',
  'http_error',
  'fetch_failed',
  // 422: fetched, but no usable feed
  'no_feed',
  'language_required',
  // 429
  'rate_limited',
  // 503
  'unavailable',
  // 504
  'discovery_timeout',
] as const;
export const SourceErrorCodeSchema = z.enum(SOURCE_ERROR_CODES);
export type SourceErrorCode = z.infer<typeof SourceErrorCodeSchema>;

/** True when `code` (e.g. `ApiError.code`) is one of the known `/sources` error codes. */
export const isSourceErrorCode = (code: unknown): code is SourceErrorCode =>
  SourceErrorCodeSchema.safeParse(code).success;

/** Body of `GET /sources`. */
export const SourceListSchema = z.object({ sources: z.array(SourceSchema) });
