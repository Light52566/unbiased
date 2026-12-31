import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { cors } from 'hono/cors';
import {
  ArticleDetailSchema,
  ArticleParamsSchema,
  ArticleQuerySchema,
  type GetArticle,
} from './articles.js';
import { AXES_CACHE_CONTROL, AxisListSchema, type ListAxes } from './axes.js';
import { defaultCacheControl, publicCache } from './cache.js';
import {
  EVENT_LIST_WINDOW_DAYS,
  EVENT_MIN_SOURCES,
  EventArticlesQuerySchema,
  EventDetailSchema,
  EventPageSchema,
  EventParamsSchema,
  EventQuerySchema,
  type GetEvent,
  type ListEvents,
} from './events.js';
import { AUTH_MOUNT, sessionMiddleware, type AuthService } from './auth.js';
import {
  DEFAULT_NEW_CLIENTS_LIMIT,
  DEFAULT_NEW_CLIENTS_WINDOW_MS,
  registerAdminRoutes,
  trackActiveClients,
  type AdminDeps,
} from './admin.js';
import type { AdminStore } from './admin-store.js';
import {
  clientAddress,
  rateLimit,
  signedInUser,
  type RateLimitOptions,
  type RateLimitStore,
} from './rate-limit.js';
import type { ReportError } from './monitoring.js';
import { registerSentryTunnel } from './sentry-tunnel.js';
import { registerListRoutes } from './lists/routes.js';
import type { ListStore } from './lists/store.js';
import { registerScoreRoute, type ScoreRouteDeps } from './score.js';
import { registerSettingsRoutes } from './settings/routes.js';
import { registerAccountRoutes } from './account/routes.js';
import { registerFeedbackAdminRoute, registerFeedbackRoutes } from './feedback/routes.js';
import type { FeedbackStore } from './feedback/store.js';
import { registerUsageEventRoutes, registerUsageFunnelAdminRoute } from './usage-events/routes.js';
import type { UsageEventStore } from './usage-events/store.js';
import type { AccountStore } from './account/store.js';
import { registerPlanAdminRoutes } from './plans/admin-routes.js';
import { registerPlansRoute, registerUsageRoute } from './plans/routes.js';
import { registerRevenueCatWebhook, type RevenueCatDeps } from './plans/revenuecat.js';
import type { PlanStore } from './plans/store.js';
import type { SettingsStore } from './settings/store.js';
import { registerSourceRoutes } from './sources/routes.js';
import { createSafeFetcher, type PageFetcher } from './sources/safe-fetch.js';
import type { SourceStore } from './sources/store.js';

import { decodeCursor, FeedPageSchema, FeedQuerySchema, type ListFeed } from './feed.js';
import { rankForBalance } from './ranker.js';
import {
  balanceTargets,
  BLINDSPOT_MIN_SCORED,
  filterFromSearchParams,
  NO_AUTH_METHODS,
  orderFromSearchParams,
} from '@unbiased/shared';

/** Result of probing the database. `unconfigured` means DATABASE_URL is not set. */
export type DbStatus = 'ok' | 'down' | 'unconfigured';

/**
 * Result of probing the worker's heartbeat: `ok` when a scheduled job finished recently,
 * `stale` when the newest is too old, `never_run` before the first one, `unknown` when the
 * database cannot tell.
 */
export type WorkerStatus = 'ok' | 'stale' | 'never_run' | 'unknown';

export interface AppDeps {
  /** Version reported by /health (image tag, git sha or package version). */
  version: string;
  /** Probes the database. Must not throw; report failures as `down`. */
  checkDb: () => Promise<DbStatus>;
  /** Probes the worker's heartbeat. Must not throw. Omit and /health/worker answers 503. */
  checkWorker?: () => Promise<WorkerStatus>;
  /** Reads a feed page. Undefined when there is no database; /feed then answers 503. */
  listFeed?: ListFeed;
  /** Reads an events page. Undefined when there is no database; /events then answers 503. */
  listEvents?: ListEvents;
  /** Reads one event. Undefined when there is no database; /events/{id} then answers 503. */
  getEvent?: GetEvent;
  /** Reads one article. Undefined when there is no database; /articles/{id} then answers 503. */
  getArticle?: GetArticle;
  /** Reads the bias axes. Undefined when there is no database; /axes then answers 503. */
  listAxes?: ListAxes;
  /** Source storage; omit when there is no database (source routes then answer 503). */
  sources?: SourceStore;
  /** Fetcher for user-submitted URLs. Defaults to the SSRF-guarded fetcher. */
  fetchPage?: PageFetcher;
  /** Deadline for one whole feed discovery in POST /sources. */
  discoveryDeadlineMs?: number;
  /**
   * Where rate-limit windows are counted: Redis (REDIS_URL) in production, so every API
   * process shares them and restarts keep them. Default: each limiter in this process's memory.
   */
  rateLimitStore?: RateLimitStore;
  /** Per-client limit on POST /sources. Defaults to 10 per minute by socket address. */
  sourcesRateLimit?: Partial<Pick<RateLimitOptions, 'limit' | 'windowMs' | 'clientKey'>>;
  /** Browser origins allowed by CORS (exact match). Empty or omitted: no CORS headers. */
  corsOrigins?: readonly string[];
  /** Worker that POST /score forwards to. Omit `workerUrl` and POST /score answers 503. */
  score?: ScoreRouteDeps;
  /** Per signed-in reader limit on POST /sources, on top of the per-client one. 50 a day. */
  sourcesUserRateLimit?: Partial<Pick<RateLimitOptions, 'windowMs'>> & { limit?: number };
  /** Per-client limit on POST /score. Defaults to 10 per minute by socket address. */
  scoreRateLimit?: Partial<Pick<RateLimitOptions, 'limit' | 'windowMs' | 'clientKey'>>;
  /**
   * Per signed-in reader limit on POST /score, on top of the per-client one, so one account
   * on many addresses can't run up LLM costs. Defaults to 200 a day.
   */
  scoreUserRateLimit?: Partial<Pick<RateLimitOptions, 'windowMs'>> & { limit?: number };
  /** Admin dashboard routes; omitted = they answer 404. */
  admin?: AdminDeps;
  /** Counts app installs that load the feed (active users). Omit to count nothing. */
  recordClient?: AdminStore['recordClient'];
  /**
   * New install ids one client address may add to the active-user count per window, so a
   * script inventing ids can't inflate it. Defaults to 30 per hour by socket address. POST
   * /usage-events has its own budget with the same values.
   */
  newClientsRateLimit?: Partial<Pick<RateLimitOptions, 'windowMs'>> & {
    limit?: number;
    clientKey?: (c: Context) => string;
  };
  /** Accounts (Better Auth). Omit and /auth/* answers 503 and every request is anonymous. */
  auth?: AuthService;
  /**
   * Limits on POST /auth/sign-in/magic-link (each sends an email): `limit` per client address
   * and `emailLimit` per email address, both per `windowMs`. `clientKey` is also the address
   * Better Auth sees (as the only X-Forwarded-For value). Defaults: 10 per address and 3 per
   * email per 15 minutes, by socket address.
   */
  magicLinkRateLimit?: Partial<Pick<RateLimitOptions, 'limit' | 'windowMs' | 'clientKey'>> & {
    emailLimit?: number;
  };
  /** Readers' lists; omit when there is no database (list routes then answer 503). */
  lists?: ListStore;
  /** Readers' synced settings; omit when there is no database (/me/settings then answers 503). */
  settings?: SettingsStore;
  /** Readers' data export and erasure; omit when there is no database (then 503). */
  account?: AccountStore;
  /** Plans and who holds one; omit when there is no database. */
  plans?: PlanStore;
  /**
   * POST /webhooks/revenuecat: purchases from RevenueCat give and end plans (stored in `plans`).
   * Without both secrets, or without `plans`, the route answers 503.
   */
  revenueCat?: Omit<RevenueCatDeps, 'plans'>;
  /** Beta testers' feedback; omit when there is no database (POST /feedback then answers 503). */
  feedback?: FeedbackStore;
  /** Per-client limit on POST /feedback. Defaults to 5 per hour by socket address. */
  feedbackRateLimit?: Partial<Pick<RateLimitOptions, 'limit' | 'windowMs' | 'clientKey'>>;
  /** Consented usage events (#320); omit when there is no database (the routes answer 503). */
  usageEvents?: UsageEventStore;
  /** Per-client limit on POST /usage-events. Defaults to 60 per hour by socket address. */
  usageEventsRateLimit?: Partial<Pick<RateLimitOptions, 'limit' | 'windowMs' | 'clientKey'>>;
  /** Reports unhandled errors (Sentry when SENTRY_DSN is set, see monitoring.ts). */
  reportError?: ReportError;
  /**
   * POST /monitoring forwards the app's Sentry envelopes for this DSN (APP_SENTRY_DSN) only.
   * Omit and the route answers 404.
   */
  appSentryDsn?: string;
  /** Fetch for POST /monitoring's forward to Sentry; injectable for tests. */
  sentryFetch?: typeof fetch;
  /** Per-client limit on POST /monitoring. Defaults to 30 per minute by socket address. */
  monitoringRateLimit?: Partial<Pick<RateLimitOptions, 'limit' | 'windowMs' | 'clientKey'>>;
}

export const DEFAULT_SOURCES_RATE_LIMIT = 10;
export const DEFAULT_SOURCES_RATE_WINDOW_MS = 60_000;
export const DEFAULT_SCORE_RATE_LIMIT = 10;
export const DEFAULT_SCORE_RATE_WINDOW_MS = 60_000;
export const DEFAULT_SOURCES_USER_RATE_LIMIT = 50;
export const DEFAULT_SCORE_USER_RATE_LIMIT = 200;
export const DEFAULT_USER_RATE_WINDOW_MS = 24 * 60 * 60_000;
export const DEFAULT_MAGIC_LINK_RATE_LIMIT = 10;
export const DEFAULT_MAGIC_LINK_EMAIL_RATE_LIMIT = 3;
export const DEFAULT_MAGIC_LINK_RATE_WINDOW_MS = 15 * 60_000;
export const DEFAULT_MONITORING_RATE_LIMIT = 30;
export const DEFAULT_MONITORING_RATE_WINDOW_MS = 60_000;
export const DEFAULT_FEEDBACK_RATE_LIMIT = 5;
export const DEFAULT_FEEDBACK_RATE_WINDOW_MS = 60 * 60_000;
export const DEFAULT_USAGE_EVENTS_RATE_LIMIT = 60;
export const DEFAULT_USAGE_EVENTS_RATE_WINDOW_MS = 60 * 60_000;

/** Email address in a magic-link request body, lowercased; '' when there is none. */
async function magicLinkEmail(c: Context): Promise<string> {
  // Read a clone: Better Auth reads the original body afterwards.
  const body: unknown = await c.req.raw
    .clone()
    .json()
    .catch(() => null);
  const email = (body as { email?: unknown } | null)?.email;
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

export const ErrorSchema = z
  .object({
    error: z.enum(['invalid_request', 'not_found', 'plan_required', 'unauthorized', 'unavailable']),
    message: z.string(),
    issues: z
      .array(z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string() }))
      .optional(),
  })
  .openapi('Error');

interface Issue {
  path: readonly PropertyKey[];
  message: string;
}
const toIssues = (issues: readonly Issue[]) =>
  issues.map((issue) => ({
    path: issue.path.map((p) => (typeof p === 'number' ? p : String(p))),
    message: issue.message,
  }));

const invalidRequest = (message: string, issues: readonly Issue[]) => ({
  error: 'invalid_request' as const,
  message,
  issues: toIssues(issues),
});

export const HealthSchema = z
  .object({
    status: z.enum(['ok', 'degraded']).openapi({
      description: '`ok` when every dependency is up, `degraded` otherwise',
    }),
    version: z.string().openapi({ example: '0.0.0' }),
    db: z.enum(['ok', 'down', 'unconfigured']).openapi({
      description: 'Postgres reachability',
    }),
  })
  .openapi('Health');

const healthRoute = createRoute({
  method: 'get',
  path: '/health',
  tags: ['meta'],
  summary: 'Liveness and dependency status',
  description:
    'Always answers 200 while the process is up, so the deploy health check passes; read `db` for the database state.',
  responses: {
    200: {
      description: 'API is running',
      content: { 'application/json': { schema: HealthSchema } },
    },
  },
});

/** Outside uptime checks must see the live answer, never a CDN or browser copy. */
const UNCACHED = 'no-store';
const noStoreHeader = {
  'Cache-Control': { schema: { type: 'string' as const, example: UNCACHED } },
};

export const ReadySchema = z
  .object({
    status: z.enum(['ok', 'unavailable']).openapi({
      description: '`ok` when the database answers',
    }),
  })
  .openapi('Ready');

const readyRoute = createRoute({
  method: 'get',
  path: '/health/ready',
  tags: ['meta'],
  summary: 'Readiness for outside uptime checks: is the database answering',
  description:
    'Unlike /health, answers 503 when the database does not answer (or is not configured). ' +
    'Never cached; shows no internal details.',
  responses: {
    200: {
      description: 'The database answers',
      headers: noStoreHeader,
      content: { 'application/json': { schema: ReadySchema } },
    },
    503: {
      description: 'The database does not answer',
      headers: noStoreHeader,
      content: { 'application/json': { schema: ReadySchema } },
    },
  },
});

export const WorkerHealthSchema = z
  .object({
    status: z.enum(['ok', 'stale', 'never_run', 'unknown']).openapi({
      description:
        '`ok`: a scheduled worker job finished within WORKER_HEARTBEAT_MAX_AGE_MINUTES. ' +
        '`stale`: none did. `never_run`: no job has finished yet (fresh install). ' +
        '`unknown`: the database cannot be read.',
    }),
  })
  .openapi('WorkerHealth');

const workerHealthRoute = createRoute({
  method: 'get',
  path: '/health/worker',
  tags: ['meta'],
  summary: 'Worker liveness for outside uptime checks: did a scheduled job finish recently',
  description:
    'Answers 200 only when the worker finished a scheduled job recently, 503 otherwise ' +
    '(including before its first run). Never cached; shows no internal details.',
  responses: {
    200: {
      description: 'A scheduled job finished recently',
      headers: noStoreHeader,
      content: { 'application/json': { schema: WorkerHealthSchema } },
    },
    503: {
      description: 'No scheduled job finished recently, or the state is unknown',
      headers: noStoreHeader,
      content: { 'application/json': { schema: WorkerHealthSchema } },
    },
  },
});

const pingRoute = createRoute({
  method: 'post',
  path: '/ping',
  tags: ['meta'],
  summary: 'Counts the app install in the `x-unbiased-client` header as active today',
  description:
    'The app sends this once a day. Signed-out GET /feed reads are often answered by the CDN ' +
    'and never reach the API, so this uncached request keeps the active-user count right. ' +
    'Answers 204 with or without a valid header.',
  responses: {
    204: { description: 'Noted' },
  },
});

const PLAN_NOTE =
  'Where sign-in is on, readers whose plan lacks all outlets (and signed-out ones) get only ' +
  'stories from the free outlets.';

const feedRoute = createRoute({
  method: 'get',
  path: '/feed',
  tags: ['feed'],
  summary: 'Articles, newest first, filtered by source, date, country, language, event and score',
  description:
    'Each item carries its global score per axis (null when unscored). ' +
    'Filters combine with AND; the values inside one list combine with OR. ' +
    'Page by passing the previous `nextCursor` as `cursor` until it is null. ' +
    PLAN_NOTE,
  request: { query: FeedQuerySchema },
  responses: {
    200: {
      description: 'One page of the feed',
      content: { 'application/json': { schema: FeedPageSchema } },
    },
    400: {
      description: 'Invalid filter, limit or cursor',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    503: {
      description: 'No database is configured',
      content: { 'application/json': { schema: ErrorSchema } },
    },
  },
});

const eventsRoute = createRoute({
  method: 'get',
  path: '/events',
  tags: ['events'],
  summary: 'Recent events with their title and article count, for the feed event filter',
  description:
    `Only events with a new story in the last ${EVENT_LIST_WINDOW_DAYS} days whose articles ` +
    'matching `countries` and `languages` (as on GET /feed) come from at least ' +
    `${EVENT_MIN_SOURCES} sources; \`articleCount\` counts those ` +
    'articles and `sourceCount` their sources. Most recently seen first; page with `nextCursor`. ' +
    'A reader limited to the free outlets gets only events one of them covers.',
  request: { query: EventQuerySchema },
  responses: {
    200: {
      description: 'One page of events',
      content: { 'application/json': { schema: EventPageSchema } },
    },
    400: {
      description: 'Invalid country, language, limit or cursor',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    503: {
      description: 'No database is configured',
      content: { 'application/json': { schema: ErrorSchema } },
    },
  },
});

const eventRoute = createRoute({
  method: 'get',
  path: '/events/{id}',
  tags: ['events'],
  summary: 'One event with a page of member articles, per-outlet scores and coverage spread',
  description:
    'Each article carries its outlet and global score per axis. `articles` holds one page, ' +
    'newest first; page by passing the previous `nextCursor` as `cursor` until it is null. ' +
    '`articleCount`, `spread` and `blindspot` always cover every member article, whatever ' +
    'the page. `spread` gives, per axis, ' +
    'the share of scored articles in each fifth from -1 to 1; `blindspot` names a side (the ' +
    'two outer fifths) holding under 10% of them, and is null on an axis with fewer than ' +
    `${BLINDSPOT_MIN_SCORED} scored articles. For a reader limited to the free outlets, ` +
    '`articles` leaves out the others and `lockedArticleCount` says how many.',
  request: { params: EventParamsSchema, query: EventArticlesQuerySchema },
  responses: {
    200: {
      description: 'The event',
      content: { 'application/json': { schema: EventDetailSchema } },
    },
    301: {
      description:
        'The event was merged into another; `Location` points to the surviving event, ' +
        'with the same query',
      headers: z.object({
        Location: z.string().openapi({
          description: 'Relative URL of the surviving event',
          example: '3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c?limit=50',
        }),
      }),
    },
    400: {
      description: 'The id is not a uuid, or the limit or cursor is invalid',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    404: {
      description: 'No event has this id',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    503: {
      description: 'No database is configured',
      content: { 'application/json': { schema: ErrorSchema } },
    },
  },
});

const articleRoute = createRoute({
  method: 'get',
  path: '/articles/{id}',
  tags: ['articles'],
  summary: 'One article with its source and its scores on every axis',
  description:
    'Each axis has the global (blended) score, its uncertainty band and the score relative to ' +
    'three peer sets: the same event, the reader feed (filter params as on GET /feed) and the ' +
    'same source over the 90 days up to the article. Null when there is no score or no peer.',
  request: { params: ArticleParamsSchema, query: ArticleQuerySchema },
  responses: {
    200: {
      description: 'The article',
      content: { 'application/json': { schema: ArticleDetailSchema } },
    },
    400: {
      description: 'The id is not a uuid, or the feed filter is invalid',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    403: {
      description: "`plan_required`: the reader's plan does not include this outlet",
      content: { 'application/json': { schema: ErrorSchema } },
    },
    404: {
      description: 'No article has this id',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    503: {
      description: 'No database is configured',
      content: { 'application/json': { schema: ErrorSchema } },
    },
  },
});

const axesRoute = createRoute({
  method: 'get',
  path: '/axes',
  tags: ['axes'],
  summary: 'The bias axes with localized names, descriptions and pole labels',
  description:
    'Every axis runs from -1 (`negativePole`) to +1 (`positivePole`). Text fields map a ' +
    'locale (e.g. `en`, `tr`) to its label; clients fall back to `en` when their locale is missing.',
  responses: {
    200: {
      description: 'Every bias axis',
      content: { 'application/json': { schema: AxisListSchema } },
      headers: z.object({
        'Cache-Control': z.string().openapi({
          description:
            'Axes rarely change, so clients and shared caches may reuse the list briefly',
          example: AXES_CACHE_CONTROL,
        }),
      }),
    },
    503: {
      description: 'No database is configured',
      content: { 'application/json': { schema: ErrorSchema } },
    },
  },
});

export const OPENAPI_CONFIG = {
  openapi: '3.1.0',
  info: {
    title: 'Unbiased API',
    version: '0.1.0',
    description: 'REST API for the Unbiased news app.',
  },
} as const;

export function createApp(deps: AppDeps) {
  const app = new OpenAPIHono({
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json(invalidRequest('Invalid request', result.error.issues), 400);
      }
    },
  });

  // Unhandled errors: report them, then answer like Hono's default handler.
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    console.error(err);
    deps.reportError?.(err, { method: c.req.method, path: c.req.path });
    return c.text('Internal Server Error', 500);
  });

  // No shared cache stores a response unless its route allows it (see publicCache below).
  app.use('*', defaultCacheControl);

  // Server to server, signed: before CORS and the session middleware, which it must not get.
  registerRevenueCatWebhook(app, { ...deps.revenueCat, plans: deps.plans });

  // Only for local dev (Expo web on another port); production serves the app on the same origin.
  if (deps.corsOrigins?.length) {
    app.use(
      '*',
      cors({
        origin: [...deps.corsOrigins],
        allowMethods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
      }),
    );
  }

  // The sign-in methods that are on, so the app shows only those buttons. All off without auth.
  app.get(`${AUTH_MOUNT}/providers`, (c) => c.json(deps.auth?.methods ?? NO_AUTH_METHODS, 200));
  // Each magic-link request sends an email: limit it per client address and per email address.
  const authClientKey = deps.magicLinkRateLimit?.clientKey ?? clientAddress(false);
  const magicLinkWindowMs = deps.magicLinkRateLimit?.windowMs ?? DEFAULT_MAGIC_LINK_RATE_WINDOW_MS;
  app.post(
    `${AUTH_MOUNT}/sign-in/magic-link`,
    rateLimit({
      name: 'magic-link:ip',
      store: deps.rateLimitStore,
      limit: deps.magicLinkRateLimit?.limit ?? DEFAULT_MAGIC_LINK_RATE_LIMIT,
      windowMs: magicLinkWindowMs,
      clientKey: authClientKey,
    }),
    rateLimit({
      name: 'magic-link:email',
      store: deps.rateLimitStore,
      limit: deps.magicLinkRateLimit?.emailLimit ?? DEFAULT_MAGIC_LINK_EMAIL_RATE_LIMIT,
      windowMs: magicLinkWindowMs,
      clientKey: magicLinkEmail,
    }),
  );
  // Sign-in (/api/auth/* behind Caddy). Better Auth answers these itself, outside OpenAPI.
  app.on(['GET', 'POST'], `${AUTH_MOUNT}/*`, async (c) => {
    if (!deps.auth) {
      return c.json({ error: 'unavailable' as const, message: 'Sign-in is not configured' }, 503);
    }
    // Better Auth keys its own limiter and session records on X-Forwarded-For and trusts it only
    // as a single value. Hand it the address we resolved (last proxy hop with TRUST_PROXY, else
    // the socket), so it sees the real client and a visitor cannot pick their own.
    const headers = new Headers(c.req.raw.headers);
    headers.set('x-forwarded-for', (await authClientKey(c)) ?? 'unknown');
    return deps.auth.handler(new Request(c.req.raw, { headers }));
  });
  // The app's error reports, tunnelled past ad blockers. Registered before the session
  // middleware: forwarding needs no reader, so it never looks up the reader's session.
  registerSentryTunnel(app, {
    appDsn: deps.appSentryDsn,
    fetch: deps.sentryFetch,
    rateLimit: rateLimit({
      name: 'monitoring:ip',
      store: deps.rateLimitStore,
      limit: deps.monitoringRateLimit?.limit ?? DEFAULT_MONITORING_RATE_LIMIT,
      windowMs: deps.monitoringRateLimit?.windowMs ?? DEFAULT_MONITORING_RATE_WINDOW_MS,
      clientKey: deps.monitoringRateLimit?.clientKey ?? clientAddress(false),
    }),
  });
  // Every other route sees the reader (or null); requireUser gates those that need one.
  app.use('*', sessionMiddleware(deps.auth));

  app.openapi(healthRoute, async (c) => {
    const db = await deps.checkDb();
    return c.json(
      {
        status: db === 'ok' ? ('ok' as const) : ('degraded' as const),
        version: deps.version,
        db,
      },
      200,
    );
  });

  app.openapi(readyRoute, async (c) => {
    c.header('Cache-Control', UNCACHED);
    const db = await deps.checkDb();
    return db === 'ok'
      ? c.json({ status: 'ok' as const }, 200)
      : c.json({ status: 'unavailable' as const }, 503);
  });

  app.openapi(workerHealthRoute, async (c) => {
    c.header('Cache-Control', UNCACHED);
    const status = deps.checkWorker ? await deps.checkWorker() : 'unknown';
    return status === 'ok' ? c.json({ status }, 200) : c.json({ status }, 503);
  });

  // Plans apply only where readers can sign in; elsewhere everything stays open.
  const canSignIn = Object.values(deps.auth?.methods ?? NO_AUTH_METHODS).some(Boolean);
  const plans = canSignIn ? deps.plans : undefined;
  /** The outlets this reader may see (signed out counts as Free); undefined for every one. */
  const outlets = async (c: Context) => plans?.outlets(c.get('user')?.id ?? null);

  // The shared corpus: public (CDN-cacheable) for signed-out readers, private once signed in.
  const cachePublicReads = publicCache();
  for (const path of ['/feed', '/events', '/events/:id', '/articles/:id']) {
    app.use(path, (c, next) => (c.req.method === 'GET' ? cachePublicReads(c, next) : next()));
  }

  // Active installs: from /feed when it reaches us, and from the app's daily POST /ping, which
  // the CDN never caches (#875). One counter, so the same install is recorded once a day.
  if (deps.recordClient) {
    const trackClients = trackActiveClients(deps.recordClient, undefined, {
      limit: deps.newClientsRateLimit?.limit ?? DEFAULT_NEW_CLIENTS_LIMIT,
      windowMs: deps.newClientsRateLimit?.windowMs ?? DEFAULT_NEW_CLIENTS_WINDOW_MS,
      clientKey: deps.newClientsRateLimit?.clientKey ?? clientAddress(false),
      store: deps.rateLimitStore,
    });
    app.use('/feed', trackClients);
    app.use('/ping', (c, next) => (c.req.method === 'POST' ? trackClients(c, next) : next()));
  }
  app.openapi(pingRoute, (c) => c.body(null, 204));

  app.openapi(feedRoute, async (c) => {
    const params = c.req.valid('query');
    const filter = filterFromSearchParams(params, Object.keys(c.req.queries()));
    if (!filter.success) {
      return c.json(invalidRequest('Invalid filter', filter.error.issues), 400);
    }
    const cursor = params.cursor === undefined ? undefined : decodeCursor(params.cursor);
    if (params.cursor !== undefined && !cursor) {
      return c.json(
        invalidRequest('Invalid cursor', [
          { path: ['cursor'], message: 'Not a cursor issued by this API' },
        ]),
        400,
      );
    }
    const order = orderFromSearchParams(params, Object.keys(c.req.queries()));
    if (!order.success) {
      return c.json(invalidRequest('Invalid sort or balance', order.error.issues), 400);
    }
    if (!deps.listFeed) {
      return c.json({ error: 'unavailable' as const, message: 'No database is configured' }, 503);
    }
    const page = await deps.listFeed({
      filter: filter.data,
      limit: params.limit,
      cursor,
      outlets: await outlets(c),
    });
    if (order.data.sort !== 'balanced') return c.json(page, 200);
    // Each page is re-ranked on its own, so the cursor (the oldest article of the page) holds.
    const target = balanceTargets(order.data);
    return c.json({ ...page, items: rankForBalance(page.items, { target }) }, 200);
  });

  app.openapi(eventsRoute, async (c) => {
    const { countries, languages, limit, cursor: rawCursor } = c.req.valid('query');
    // GET /events takes no axis params, so there is no `axis.<id>` key to check.
    const filter = filterFromSearchParams({ countries, languages }, []);
    if (!filter.success) {
      return c.json(invalidRequest('Invalid filter', filter.error.issues), 400);
    }
    const cursor = rawCursor === undefined ? undefined : decodeCursor(rawCursor);
    if (rawCursor !== undefined && !cursor) {
      return c.json(
        invalidRequest('Invalid cursor', [
          { path: ['cursor'], message: 'Not a cursor issued by this API' },
        ]),
        400,
      );
    }
    if (!deps.listEvents) {
      return c.json({ error: 'unavailable' as const, message: 'No database is configured' }, 503);
    }
    // Only countries and languages were parsed, so the filter holds nothing else.
    const query = { ...filter.data, limit, cursor, outlets: await outlets(c) };
    return c.json(await deps.listEvents(query), 200);
  });

  app.openapi(eventRoute, async (c) => {
    const { id } = c.req.valid('param');
    const { languages: rawLanguages, limit, cursor: rawCursor } = c.req.valid('query');
    // Validated like the feed's languages filter; here it only picks the fallback title.
    const filter = filterFromSearchParams({ languages: rawLanguages }, []);
    if (!filter.success) {
      return c.json(invalidRequest('Invalid filter', filter.error.issues), 400);
    }
    const { languages } = filter.data;
    const cursor = rawCursor === undefined ? undefined : decodeCursor(rawCursor);
    if (rawCursor !== undefined && !cursor) {
      return c.json(
        invalidRequest('Invalid cursor', [
          { path: ['cursor'], message: 'Not a cursor issued by this API' },
        ]),
        400,
      );
    }
    if (!deps.getEvent) {
      return c.json({ error: 'unavailable' as const, message: 'No database is configured' }, 503);
    }
    const event = await deps.getEvent(id, {
      languages,
      limit,
      cursor,
      outlets: await outlets(c),
    });
    if (!event) {
      return c.json({ error: 'not_found' as const, message: 'No event has this id' }, 404);
    }
    if ('movedTo' in event) {
      // Relative to /events/{id}, so it holds behind any path prefix; paging params carry over.
      return c.redirect(`${event.movedTo}${new URL(c.req.url).search}`, 301);
    }
    return c.json(event, 200);
  });

  app.openapi(articleRoute, async (c) => {
    const { id } = c.req.valid('param');
    const filter = filterFromSearchParams(c.req.valid('query'), Object.keys(c.req.queries()));
    if (!filter.success) {
      return c.json(invalidRequest('Invalid filter', filter.error.issues), 400);
    }
    if (!deps.getArticle) {
      return c.json({ error: 'unavailable' as const, message: 'No database is configured' }, 503);
    }
    const article = await deps.getArticle(id, filter.data, { outlets: await outlets(c) });
    if (!article) {
      return c.json({ error: 'not_found' as const, message: 'No article has this id' }, 404);
    }
    if ('locked' in article) {
      return c.json(
        { error: 'plan_required' as const, message: 'Your plan does not include this outlet' },
        403,
      );
    }
    return c.json(article, 200);
  });

  app.openapi(axesRoute, async (c) => {
    if (!deps.listAxes) {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: 'unavailable' as const, message: 'No database is configured' }, 503);
    }
    const axes = await deps.listAxes();
    c.header('Cache-Control', AXES_CACHE_CONTROL);
    return c.json({ axes }, 200);
  });

  // Each POST /sources can make several outbound fetches, so it is rate limited per client
  // address and, for a signed-in reader, per account.
  const limitSources = rateLimit({
    name: 'sources:ip',
    store: deps.rateLimitStore,
    limit: deps.sourcesRateLimit?.limit ?? DEFAULT_SOURCES_RATE_LIMIT,
    windowMs: deps.sourcesRateLimit?.windowMs ?? DEFAULT_SOURCES_RATE_WINDOW_MS,
    clientKey: deps.sourcesRateLimit?.clientKey ?? clientAddress(false),
  });
  const limitSourcesPerUser = rateLimit({
    name: 'sources:user',
    store: deps.rateLimitStore,
    limit: deps.sourcesUserRateLimit?.limit ?? DEFAULT_SOURCES_USER_RATE_LIMIT,
    windowMs: deps.sourcesUserRateLimit?.windowMs ?? DEFAULT_USER_RATE_WINDOW_MS,
    clientKey: signedInUser,
  });
  app.use('/sources', (c, next) => (c.req.method === 'POST' ? limitSources(c, next) : next()));
  app.use('/sources', (c, next) =>
    c.req.method === 'POST' ? limitSourcesPerUser(c, next) : next(),
  );

  registerSourceRoutes(app, {
    sources: deps.sources,
    fetchPage: deps.fetchPage ?? createSafeFetcher(),
    discoveryDeadlineMs: deps.discoveryDeadlineMs,
    plans,
    outlets,
  });

  // Each POST /score makes paid LLM calls in the worker, so it is rate limited per client
  // address and, for a signed-in reader, per account.
  const limitScore = rateLimit({
    name: 'score:ip',
    store: deps.rateLimitStore,
    limit: deps.scoreRateLimit?.limit ?? DEFAULT_SCORE_RATE_LIMIT,
    windowMs: deps.scoreRateLimit?.windowMs ?? DEFAULT_SCORE_RATE_WINDOW_MS,
    clientKey: deps.scoreRateLimit?.clientKey ?? clientAddress(false),
  });
  const limitScorePerUser = rateLimit({
    name: 'score:user',
    store: deps.rateLimitStore,
    limit: deps.scoreUserRateLimit?.limit ?? DEFAULT_SCORE_USER_RATE_LIMIT,
    windowMs: deps.scoreUserRateLimit?.windowMs ?? DEFAULT_USER_RATE_WINDOW_MS,
    clientKey: signedInUser,
  });
  app.use('/score', (c, next) => (c.req.method === 'POST' ? limitScore(c, next) : next()));
  app.use('/score', (c, next) => (c.req.method === 'POST' ? limitScorePerUser(c, next) : next()));
  registerScoreRoute(app, { ...deps.score, plans });
  registerPlansRoute(app, deps.plans);
  registerUsageRoute(app, deps.plans);
  registerListRoutes(app, { lists: deps.lists });
  registerSettingsRoutes(app, { settings: deps.settings });
  registerAccountRoutes(app, { account: deps.account });
  // Anyone may send feedback, so it is rate limited per client address.
  registerFeedbackRoutes(app, {
    feedback: deps.feedback,
    rateLimit: rateLimit({
      name: 'feedback:ip',
      store: deps.rateLimitStore,
      limit: deps.feedbackRateLimit?.limit ?? DEFAULT_FEEDBACK_RATE_LIMIT,
      windowMs: deps.feedbackRateLimit?.windowMs ?? DEFAULT_FEEDBACK_RATE_WINDOW_MS,
      clientKey: deps.feedbackRateLimit?.clientKey ?? clientAddress(false),
    }),
  });
  // Consented usage events come from signed-out installs too: rate limited per address.
  registerUsageEventRoutes(app, {
    usageEvents: deps.usageEvents,
    rateLimit: rateLimit({
      name: 'usage-events:ip',
      store: deps.rateLimitStore,
      limit: deps.usageEventsRateLimit?.limit ?? DEFAULT_USAGE_EVENTS_RATE_LIMIT,
      windowMs: deps.usageEventsRateLimit?.windowMs ?? DEFAULT_USAGE_EVENTS_RATE_WINDOW_MS,
      clientKey: deps.usageEventsRateLimit?.clientKey ?? clientAddress(false),
    }),
    // Same budget as the active-user count, counted separately (#946).
    newInstalls: {
      limit: deps.newClientsRateLimit?.limit ?? DEFAULT_NEW_CLIENTS_LIMIT,
      windowMs: deps.newClientsRateLimit?.windowMs ?? DEFAULT_NEW_CLIENTS_WINDOW_MS,
      clientKey: deps.newClientsRateLimit?.clientKey ?? clientAddress(false),
      store: deps.rateLimitStore,
    },
    now: deps.admin?.now,
  });
  registerAdminRoutes(
    app,
    deps.admin ?? {
      envBudgetUsd: null,
      geminiBudgetShare: 0.5,
      providers: { anthropic: false, gemini: false },
    },
  );

  if (deps.plans) registerPlanAdminRoutes(app, deps.plans);
  registerFeedbackAdminRoute(app, deps.feedback);
  registerUsageFunnelAdminRoute(app, deps.usageEvents, deps.admin?.now);

  app.doc31('/openapi.json', OPENAPI_CONFIG);

  return app;
}

/** The OpenAPI document for every registered route, without starting a server. */
export function buildOpenApiDocument() {
  const app = createApp({ version: '0.0.0', checkDb: async () => 'unconfigured' });
  return app.getOpenAPI31Document(OPENAPI_CONFIG);
}
