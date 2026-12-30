import { createHash } from 'node:crypto';

import { createRoute, z, type OpenAPIHono } from '@hono/zod-openapi';
import {
  USAGE_EVENTS,
  USAGE_FUNNEL_DEFAULT_WEEKS,
  USAGE_FUNNEL_MAX_WEEKS,
  UsageEventInputSchema,
} from '@unbiased/shared';
import { bodyLimit } from 'hono/body-limit';
import type { Context, MiddlewareHandler } from 'hono';

import type { NewClientsLimit } from '../admin.js';
import { memoryStore } from '../rate-limit.js';
import { buildFunnel, weekStart, type UsageEventStore } from './store.js';

export interface UsageEventRouteDeps {
  /** Undefined when there is no database; the routes then answer 503. */
  usageEvents?: UsageEventStore;
  /** Per-client limit on POST /usage-events (see app.ts). */
  rateLimit: MiddlewareHandler;
  /**
   * New install ids one client address may have events stored for per window (#946). Events
   * from ids over the budget are dropped, and the request still answers 204. Omit: no cap.
   */
  newInstalls?: NewClientsLimit;
  now?: () => Date;
}

/** Install ids remembered per process as already counted today, like trackActiveClients. */
const MAX_SEEN = 100_000;

/** Largest request body POST /usage-events reads: an event name and a UUID fit in far less. */
export const USAGE_EVENT_MAX_BYTES = 1024;

/** The CDN and browsers must never keep or replay a usage event. */
const UNCACHED = 'no-store';

const UsageEventErrorSchema = z
  .object({
    error: z.enum(['invalid_request', 'too_large', 'rate_limited', 'unavailable']),
    message: z.string(),
  })
  .openapi('UsageEventError');

const json = <T extends z.ZodType>(schema: T, description: string) => ({
  description,
  content: { 'application/json': { schema } },
});

const postRoute = createRoute({
  method: 'post',
  path: '/usage-events',
  tags: ['meta'],
  summary: 'Note a usage event the reader agreed to share',
  description:
    `Only these events: ${USAGE_EVENTS.map((e) => `\`${e}\``).join(', ')}, with the app's ` +
    'random install id. Any other field is refused. The id is stored hashed, once per install, ' +
    'event and UTC day; no account, IP address or article is stored. Never cached.',
  request: {
    body: {
      required: true,
      content: {
        'application/json': { schema: UsageEventInputSchema.openapi('UsageEventInput') },
      },
    },
  },
  responses: {
    204: { description: 'Noted' },
    400: json(UsageEventErrorSchema, 'Unknown event, extra field or invalid install id'),
    413: json(UsageEventErrorSchema, 'Body too large'),
    429: json(UsageEventErrorSchema, 'Too many events from this address; see Retry-After'),
    503: json(UsageEventErrorSchema, 'No database is configured'),
  },
});

const unavailable = { error: 'unavailable' as const, message: 'No database is configured' };

/** The install id as stored: SHA-256 hex of the lowercased UUID, like `client_activity`. */
export const hashInstallId = (id: string) =>
  createHash('sha256').update(id.toLowerCase()).digest('hex');

export function registerUsageEventRoutes(app: OpenAPIHono, deps: UsageEventRouteDeps): void {
  const now = deps.now ?? (() => new Date());
  const newInstalls = deps.newInstalls;
  const budgetStore = newInstalls?.store ?? memoryStore({ now: () => now().getTime() });
  let seenDay = '';
  const seen = new Set<string>();

  /** False when this id is new today and its address has used up its new-id budget. */
  const withinBudget = async (c: Context, day: string, hash: string): Promise<boolean> => {
    if (!newInstalls) return true;
    if (day !== seenDay || seen.size >= MAX_SEEN) {
      seen.clear();
      seenDay = day;
    }
    if (seen.has(hash)) return true;
    seen.add(hash); // Before any await, so concurrent events from this id cost one.
    const over = await budgetStore
      .hit(`usage-events:new:${newInstalls.clientKey(c)}`, newInstalls.windowMs)
      .then(({ count }) => count > newInstalls.limit)
      .catch(() => false); // A failing store must not stop the count.
    if (over) seen.delete(hash); // Counted later if it is a real install that keeps coming back.
    return !over;
  };

  app.use('/usage-events', async (c, next) => {
    await next();
    c.res.headers.set('Cache-Control', UNCACHED);
  });
  app.use('/usage-events', (c, next) =>
    c.req.method === 'POST' ? deps.rateLimit(c, next) : next(),
  );
  app.use(
    '/usage-events',
    bodyLimit({
      maxSize: USAGE_EVENT_MAX_BYTES,
      onError: (c) => c.json({ error: 'too_large' as const, message: 'Body too large' }, 413),
    }),
  );

  app.openapi(postRoute, async (c) => {
    if (!deps.usageEvents) return c.json(unavailable, 503);
    const { event, installId } = c.req.valid('json');
    const day = now().toISOString().slice(0, 10);
    const hash = hashInstallId(installId);
    // Over the budget: a script inventing ids. Answer as usual so readers never see an error.
    if (!(await withinBudget(c, day, hash))) return c.body(null, 204);
    try {
      await deps.usageEvents.record(day, event, hash);
    } catch (error) {
      seen.delete(hash);
      throw error;
    }
    return c.body(null, 204);
  });
}

const FunnelQuerySchema = z.object({
  weeks: z.coerce
    .number()
    .int()
    .min(1)
    .max(USAGE_FUNNEL_MAX_WEEKS)
    .default(USAGE_FUNNEL_DEFAULT_WEEKS),
});

const DAY_MS = 86_400_000;

/**
 * GET /admin/usage-funnel?weeks=N: per ISO week, how many installs did each step. Register
 * after registerAdminRoutes: its guard on `/admin/*` checks the admin token. Left out of the
 * public OpenAPI document like the other admin routes.
 */
export function registerUsageFunnelAdminRoute(
  app: OpenAPIHono,
  usageEvents?: UsageEventStore,
  now: () => Date = () => new Date(),
): void {
  app.get('/admin/usage-funnel', async (c) => {
    const query = FunnelQuerySchema.safeParse({ weeks: c.req.query('weeks') });
    if (!query.success) {
      return c.json({ error: 'invalid_request' as const, message: 'Invalid weeks' }, 400);
    }
    if (!usageEvents) return c.json(unavailable, 503);
    const today = now();
    const weeks = query.data.weeks;
    const from = new Date(Date.parse(weekStart(today)) - (weeks - 1) * 7 * DAY_MS);
    const rows = await usageEvents.funnel(from.toISOString().slice(0, 10));
    return c.json({ weeks: buildFunnel(rows, weeks, today) }, 200);
  });
}
