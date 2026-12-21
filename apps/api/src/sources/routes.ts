import { createRoute, z, type OpenAPIHono } from '@hono/zod-openapi';
import type { Context } from 'hono';
import {
  CountryCodeSchema,
  InvalidUrlError,
  LanguageTagSchema,
  normaliseHomepage,
  SourceErrorCodeSchema,
  SourceSchema,
  type SourceErrorCode,
} from '@unbiased/shared';
import { discoverFeed, DiscoveryError, DiscoveryTimeoutError } from './discover.js';
import { FetchError, type PageFetcher } from './safe-fetch.js';
import type { OutletAccess } from '../plans/outlets.js';
import type { PlanStore } from '../plans/store.js';
import type { SourceStore } from './store.js';

export interface SourceRouteDeps {
  /** Undefined when the database is not configured; routes then answer 503. */
  sources?: SourceStore;
  fetchPage: PageFetcher;
  /**
   * Where own sources are counted. Set = adding one needs a signed-in reader with a place left
   * in their plan; undefined = open to everyone (no way to sign in on this server).
   */
  plans?: Pick<PlanStore, 'ownSources' | 'claimSource' | 'releaseSource'>;
  /** The outlets this reader may see; undefined for every one. */
  outlets?: (c: Context) => Promise<OutletAccess | undefined>;
  /** Deadline for one whole feed discovery; defaults to DEFAULT_DISCOVERY_DEADLINE_MS. */
  discoveryDeadlineMs?: number;
}

export const ApiErrorSchema = z
  .object({
    error: SourceErrorCodeSchema.openapi({
      description:
        'Machine-readable code. `rate_limited` (429): wait for Retry-After. ' +
        '`discovery_timeout` (504): feed discovery ran past its deadline; retrying may succeed.',
      example: 'blocked_address',
    }),
    message: z.string(),
  })
  .openapi('ApiError');

const SourceOut = SourceSchema.openapi('Source');

export const SourceListSchema = z.object({ sources: z.array(SourceOut) }).openapi('SourceList');

const SourceQuerySchema = z.object({
  country: CountryCodeSchema.optional().openapi({
    param: { name: 'country', in: 'query' },
    example: 'TR',
  }),
  language: LanguageTagSchema.optional().openapi({
    param: { name: 'language', in: 'query' },
    example: 'tr',
  }),
});

export const AddSourceSchema = z
  .object({
    url: z.string().min(1).max(2048).openapi({
      description: 'RSS/Atom feed URL or any page of the site',
      example: 'https://www.example.com/',
    }),
    country: CountryCodeSchema.openapi({ example: 'TR' }),
    language: LanguageTagSchema.optional().openapi({
      description: "Publishing language; defaults to the feed's declared language",
      example: 'tr',
    }),
    name: z.string().trim().min(1).max(200).optional().openapi({
      description: 'Display name; defaults to the feed title',
    }),
  })
  .strict()
  .openapi('AddSource');

const json = <T extends z.ZodType>(schema: T, description: string) => ({
  description,
  content: { 'application/json': { schema } },
});

const listRoute = createRoute({
  method: 'get',
  path: '/sources',
  tags: ['sources'],
  summary: 'List sources, optionally filtered by country and language',
  request: { query: SourceQuerySchema },
  responses: {
    200: json(SourceListSchema, 'Matching sources, curated first'),
    400: json(ApiErrorSchema, 'Invalid query'),
    503: json(ApiErrorSchema, 'Database not configured'),
  },
});

const addRoute = createRoute({
  method: 'post',
  path: '/sources',
  tags: ['sources'],
  summary: 'Add a source from a feed or site URL',
  description:
    'Discovers the RSS/Atom feed for the URL, validates it and stores a non-curated source. ' +
    'Only public http(s) hosts are fetched, with size and time limits. Where sign-in is on it ' +
    "needs an account and a free place for own sources in the reader's plan, and only readers " +
    'who added the source see it; a curated outlet takes no place.',
  request: {
    body: { required: true, content: { 'application/json': { schema: AddSourceSchema } } },
  },
  responses: {
    201: json(SourceOut, 'Source created'),
    200: json(SourceOut, 'A source with this site or feed URL already exists'),
    400: json(ApiErrorSchema, 'Invalid request body'),
    401: json(ApiErrorSchema, 'Adding a source needs an account'),
    403: json(ApiErrorSchema, "No place left for own sources in the reader's plan"),
    422: json(ApiErrorSchema, 'URL rejected, unreachable, or has no feed'),
    429: {
      ...json(ApiErrorSchema, 'Too many requests from this client'),
      headers: z.object({
        'Retry-After': z.string().openapi({ description: 'Seconds until the limit resets' }),
      }),
    },
    503: json(ApiErrorSchema, 'Database not configured'),
    504: json(ApiErrorSchema, 'Feed discovery ran past its deadline'),
  },
});

// Same flat shape as the API's other errors: { error: code, message }.
export const apiError = (code: SourceErrorCode, message: string) => ({ error: code, message });

export function registerSourceRoutes(app: OpenAPIHono, deps: SourceRouteDeps) {
  const unconfigured = apiError('unavailable', 'Sources are unavailable: no database');

  app.openapi(listRoute, async (c) => {
    if (!deps.sources) return c.json(unconfigured, 503);
    const sources = await deps.sources.list({
      ...c.req.valid('query'),
      outlets: await deps.outlets?.(c),
    });
    return c.json({ sources }, 200);
  });

  app.openapi(addRoute, async (c) => {
    if (!deps.sources) return c.json(unconfigured, 503);
    const body = c.req.valid('json');
    const userId = c.get('user')?.id;
    const slots = deps.plans && userId ? await deps.plans.ownSources(userId) : undefined;
    if (deps.plans && !slots) {
      return c.json(apiError('account_required', 'Sign in to add a source'), 401);
    }
    const full = apiError('plan_limit_reached', 'Your plan has no place left for own sources');
    // Not when every place is taken: the URL may be one the reader already has.
    if (slots?.limit === 0) return c.json(full, 403);

    let feed;
    try {
      feed = await discoverFeed(body.url, deps.fetchPage, {
        deadlineMs: deps.discoveryDeadlineMs,
      });
    } catch (err) {
      if (err instanceof DiscoveryTimeoutError) {
        return c.json(apiError('discovery_timeout', err.message), 504);
      }
      if (err instanceof FetchError) return c.json(apiError(err.code, err.message), 422);
      if (err instanceof DiscoveryError) return c.json(apiError('no_feed', err.message), 422);
      throw err;
    }

    // Same spelling as curated sources (packages/db seed), so a respelled homepage
    // such as https://Example.com:443 matches https://example.com/.
    let siteUrl;
    try {
      siteUrl = normaliseHomepage(feed.siteUrl);
    } catch (err) {
      if (err instanceof InvalidUrlError) {
        return c.json(apiError('invalid_url', 'The site URL is not a valid URL'), 422);
      }
      throw err;
    }

    const existing = await deps.sources.findByUrl(siteUrl, feed.feedUrl);
    if (existing) {
      if (deps.plans && userId && !existing.isCurated) {
        if (!(await deps.plans.claimSource(userId, existing.id))) return c.json(full, 403);
      }
      return c.json(existing, 200);
    }
    if (slots && slots.used >= slots.limit) return c.json(full, 403);

    const language = body.language ?? feed.language;
    if (!language) {
      return c.json(
        apiError('language_required', 'The feed does not declare a language; send `language`'),
        422,
      );
    }
    const name = body.name ?? feed.title ?? new URL(siteUrl).hostname;

    const { source, created } = await deps.sources.addUserSource({
      name,
      url: siteUrl,
      feedUrl: feed.feedUrl,
      country: body.country,
      language,
    });
    if (deps.plans && userId && !source.isCurated) {
      if (!(await deps.plans.claimSource(userId, source.id))) {
        // Another request took the last place meanwhile: don't fetch a source nobody has.
        await deps.plans.releaseSource(userId, source.id);
        return c.json(full, 403);
      }
    }
    return c.json(source, created ? 201 : 200);
  });
}
