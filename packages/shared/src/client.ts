import type { z } from 'zod';

import { ArticleDetailSchema, type ArticleDetail } from './article.ts';
import { AxisListSchema, type Axis } from './axis.ts';
import {
  EventDetailSchema,
  EventPageSchema,
  eventArticlesSearchParams,
  eventSearchParams,
  type EventArticlesRequest,
  type EventDetail,
  type EventPage,
  type EventPageRequest,
} from './event.ts';
import {
  FeedPageSchema,
  feedSearchParams,
  type FeedFilter,
  type FeedPage,
  type FeedPageRequest,
} from './feed.ts';
import { SharedListSchema, type SharedList } from './list.ts';
import { PlanListSchema, PlanUsageSchema, type Plan, type PlanUsage } from './plan.ts';
import {
  ScoreSnippetResponseSchema,
  type ScoreSnippetRequest,
  type ScoreSnippetResponse,
} from './score.ts';
import {
  UserSettingsSchema,
  type UserSettings,
  type UserSettingsInput,
  type UserSettingsPatch,
} from './settings.ts';
import {
  SourceListSchema,
  SourceSchema,
  type AddSourceRequest,
  type Source,
  type SourceQuery,
} from './source.ts';

/** A request to the Unbiased API failed: a network error, an error status, or a bad body. */
export class ApiError extends Error {
  /** HTTP status, or undefined when no valid response arrived. */
  readonly status: number | undefined;
  /** The API's error code (`error` in the body, e.g. `no_feed`), when it sent one. */
  readonly code: string | undefined;
  /** Seconds to wait before retrying, from a `Retry-After` header in seconds, when sent. */
  readonly retryAfter: number | undefined;

  constructor(
    message: string,
    status?: number,
    options?: { cause?: unknown; code?: string; retryAfter?: number },
  ) {
    super(message, options);
    this.name = 'ApiError';
    this.status = status;
    this.code = options?.code;
    this.retryAfter = options?.retryAfter;
  }
}

export interface ApiClientOptions {
  /** API root, e.g. `https://example.org/api` or `http://localhost:3000`. */
  baseUrl: string;
  /** Defaults to the global fetch; pass one in tests. */
  fetch?: typeof fetch;
}

export interface ApiClient {
  getFeed(request?: FeedPageRequest & { signal?: AbortSignal }): Promise<FeedPage>;
  /**
   * One article with its source and scores. Pass the reader's feed `filter` to get
   * `relative.feed`; without it that comparison is null. A missing article throws ApiError
   * with status 404.
   */
  getArticle(
    id: string,
    options?: { filter?: FeedFilter; signal?: AbortSignal },
  ): Promise<ArticleDetail>;
  /** Sources, curated first, optionally narrowed to one country and/or language. */
  getSources(query?: SourceQuery, options?: { signal?: AbortSignal }): Promise<Source[]>;
  /**
   * Add a source by feed or site URL. Returns the new source, or the existing one with the
   * same site or feed. A rejected URL throws ApiError with the API's `code` (e.g. `no_feed`).
   * Where sign-in is on: `account_required` (401), `plan_limit_reached` (403).
   */
  addSource(request: AddSourceRequest, options?: { signal?: AbortSignal }): Promise<Source>;
  /**
   * Take a source off the signed-in reader's own ones (`DELETE /me/sources/{id}`), which frees
   * its place in their plan. Returns their usage after it; fine to repeat.
   */
  removeSource(id: string, options?: { signal?: AbortSignal }): Promise<PlanUsage>;
  /** Recent events, most recently seen first, to pick which events the feed shows. */
  getEvents(request?: EventPageRequest & { signal?: AbortSignal }): Promise<EventPage>;
  /**
   * One event with a page of its member articles (each with its outlet and global scores) and
   * the coverage spread per axis over every member. Pass `nextCursor` as `cursor` for the next
   * page. A missing event throws ApiError with status 404.
   */
  getEvent(
    id: string,
    options?: EventArticlesRequest & { signal?: AbortSignal },
  ): Promise<EventDetail>;
  /** Every bias axis with localized names, descriptions and pole labels. */
  getAxes(options?: { signal?: AbortSignal }): Promise<Axis[]>;
  /** Every plan's limits (`GET /plans`), cheapest first; no account needed. */
  getPlans(options?: { signal?: AbortSignal }): Promise<Plan[]>;
  /**
   * Score a pasted snippet on every axis. Over the rate limit this throws ApiError with
   * status 429 and `retryAfter`; without a scorer configured, status 503. Where sign-in is on
   * it needs a `fetch` that sends the session: codes `account_required` (401) and
   * `plan_limit_reached` (403).
   */
  scoreSnippet(
    request: ScoreSnippetRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ScoreSnippetResponse>;
  /**
   * A list shared by link, read without signing in. A revoked or unknown token throws ApiError
   * with status 404.
   */
  getSharedList(token: string, options?: { signal?: AbortSignal }): Promise<SharedList>;
  /** The signed-in reader's plan and usage (`GET /me/usage`); signed out, ApiError 401. */
  getUsage(options?: { signal?: AbortSignal }): Promise<PlanUsage>;
  /**
   * The signed-in reader's synced settings (`GET /me/settings`); each kind is null until
   * saved. Needs a `fetch` that sends the session; signed out this throws ApiError 401.
   */
  getSettings(options?: { signal?: AbortSignal }): Promise<UserSettings>;
  /**
   * Replace the kinds given (`PATCH /me/settings`); returns every kind after the change.
   * With `ifUpdatedAt` (the `updatedAt` per kind last read, null for none) a write that
   * another device beat throws ApiError 409 with code `conflict` and changes nothing: call
   * getSettings, adopt or reapply the change on what it returns, and patch again with the
   * new `updatedAt` values.
   */
  patchSettings(
    input: UserSettingsPatch,
    options?: { signal?: AbortSignal },
  ): Promise<UserSettings>;
  /**
   * Upload a device's settings on sign-in (`POST /me/settings/import`): each kind is
   * written only when the account has none yet. Returns what the account holds after,
   * which the device should adopt.
   */
  importSettings(
    input: UserSettingsInput,
    options?: { signal?: AbortSignal },
  ): Promise<UserSettings>;
}

/** `Retry-After` in whole seconds; undefined when missing or an HTTP date. */
function retryAfterSeconds(response: Response): number | undefined {
  const value = response.headers?.get('retry-after')?.trim();
  return value && /^\d+$/.test(value) ? Number(value) : undefined;
}

/** The `error` code of an API error body, if the body has one. */
async function errorCode(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    if (body && typeof body === 'object' && 'error' in body && typeof body.error === 'string') {
      return body.error;
    }
  } catch {
    // Not JSON: no code.
  }
  return undefined;
}

const SETTINGS = '/me/settings';

/** Typed client for the Unbiased REST API. Responses are validated with the shared schemas. */
export function createApiClient({ baseUrl, fetch: customFetch }: ApiClientOptions): ApiClient {
  const root = baseUrl.replace(/\/+$/, '');
  // Read the global at call time, so polyfills and test doubles installed later are used.
  const fetchFn: typeof fetch = (input, init) => (customFetch ?? globalThis.fetch)(input, init);

  async function requestJson(
    path: string,
    {
      signal,
      body,
      method = 'POST',
    }: { signal?: AbortSignal; body?: unknown; method?: 'POST' | 'PATCH' | 'DELETE' } = {},
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await fetchFn(
        `${root}${path}`,
        body === undefined
          ? {
              ...(method === 'DELETE' ? { method } : {}),
              headers: { accept: 'application/json' },
              signal,
            }
          : {
              method,
              headers: { accept: 'application/json', 'content-type': 'application/json' },
              body: JSON.stringify(body),
              signal,
            },
      );
    } catch (cause) {
      throw new ApiError(`Network error for ${path}`, undefined, { cause });
    }
    if (!response.ok) {
      throw new ApiError(`${path} answered ${response.status}`, response.status, {
        code: await errorCode(response),
        retryAfter: retryAfterSeconds(response),
      });
    }
    try {
      return await response.json();
    } catch (cause) {
      throw new ApiError(`${path} returned invalid JSON`, response.status, { cause });
    }
  }

  function parse<T>(schema: z.ZodType<T>, body: unknown, path: string): T {
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      throw new ApiError(`${path} returned an unexpected body`, 200, { cause: parsed.error });
    }
    return parsed.data;
  }

  return {
    async getFeed({ signal, ...request } = {}) {
      const query = feedSearchParams(request).toString();
      const path = query ? `/feed?${query}` : '/feed';
      return parse(FeedPageSchema, await requestJson(path, { signal }), '/feed');
    },

    async getArticle(id, { filter, signal } = {}) {
      const path = `/articles/${encodeURIComponent(id)}`;
      const query = feedSearchParams({ filter }).toString();
      const body = await requestJson(query ? `${path}?${query}` : path, { signal });
      return parse(ArticleDetailSchema, body, path);
    },

    async getSources(query = {}, { signal } = {}) {
      const params = new URLSearchParams();
      if (query.country) params.set('country', query.country);
      if (query.language) params.set('language', query.language);
      const qs = params.toString();
      const body = await requestJson(qs ? `/sources?${qs}` : '/sources', { signal });
      return parse(SourceListSchema, body, '/sources').sources;
    },

    async addSource(request, { signal } = {}) {
      const body = await requestJson('/sources', { signal, body: request });
      return parse(SourceSchema, body, '/sources');
    },

    async removeSource(id, { signal } = {}) {
      const path = `/me/sources/${encodeURIComponent(id)}`;
      return parse(PlanUsageSchema, await requestJson(path, { signal, method: 'DELETE' }), path);
    },

    async getEvents({ signal, ...request } = {}) {
      const query = eventSearchParams(request).toString();
      const body = await requestJson(query ? `/events?${query}` : '/events', { signal });
      return parse(EventPageSchema, body, '/events');
    },

    async getEvent(id, { signal, ...request } = {}) {
      const path = `/events/${encodeURIComponent(id)}`;
      const query = eventArticlesSearchParams(request).toString();
      const body = await requestJson(query ? `${path}?${query}` : path, { signal });
      return parse(EventDetailSchema, body, path);
    },

    async getAxes({ signal } = {}) {
      return parse(AxisListSchema, await requestJson('/axes', { signal }), '/axes').axes;
    },

    async getPlans({ signal } = {}) {
      return parse(PlanListSchema, await requestJson('/plans', { signal }), '/plans').plans;
    },

    async scoreSnippet(request, { signal } = {}) {
      const body = await requestJson('/score', { signal, body: request });
      return parse(ScoreSnippetResponseSchema, body, '/score');
    },

    async getSharedList(token, { signal } = {}) {
      const path = `/shared/lists/${encodeURIComponent(token)}`;
      return parse(SharedListSchema, await requestJson(path, { signal }), path);
    },

    async getUsage({ signal } = {}) {
      const path = '/me/usage';
      return parse(PlanUsageSchema, await requestJson(path, { signal }), path);
    },

    async getSettings({ signal } = {}) {
      return parse(UserSettingsSchema, await requestJson(SETTINGS, { signal }), SETTINGS);
    },

    async patchSettings(input, { signal } = {}) {
      const body = await requestJson(SETTINGS, { signal, body: input, method: 'PATCH' });
      return parse(UserSettingsSchema, body, SETTINGS);
    },

    async importSettings(input, { signal } = {}) {
      const path = `${SETTINGS}/import`;
      return parse(UserSettingsSchema, await requestJson(path, { signal, body: input }), path);
    },
  };
}
