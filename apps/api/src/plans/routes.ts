import { createRoute, z, type OpenAPIHono } from '@hono/zod-openapi';
import {
  PlanListSchema as SharedPlanListSchema,
  PlanSchema,
  PlanUsageSchema,
} from '@unbiased/shared';

import { requireUser } from '../auth.js';
import type { PlanStore } from './store.js';

const UsageErrorSchema = z
  .object({
    error: z.enum(['invalid_request', 'unauthorized', 'unavailable']),
    message: z.string(),
  })
  .openapi('UsageError');

const json = <T extends z.ZodType>(schema: T, description: string) => ({
  description,
  content: { 'application/json': { schema } },
});

const usageRoute = createRoute({
  method: 'get',
  path: '/me/usage',
  tags: ['account'],
  // The `session` scheme is registered with the list routes.
  security: [{ session: [] }],
  summary: "The signed-in reader's plan and how much of it is used this month",
  responses: {
    200: json(PlanUsageSchema.openapi('PlanUsage'), 'Plan and usage'),
    401: json(UsageErrorSchema, 'Not signed in'),
    503: json(UsageErrorSchema, 'No database is configured'),
  },
});

const removeSourceRoute = createRoute({
  method: 'delete',
  path: '/me/sources/{id}',
  tags: ['account'],
  security: [{ session: [] }],
  summary: "Take a source off the signed-in reader's own ones, which frees its place",
  description: 'Fine to repeat. A source no reader has any more is no longer fetched.',
  request: {
    params: z.object({ id: z.uuid().openapi({ param: { name: 'id', in: 'path' } }) }),
  },
  responses: {
    200: json(PlanUsageSchema.openapi('PlanUsage'), 'Plan and usage after the removal'),
    400: json(UsageErrorSchema, 'The id is not a uuid'),
    401: json(UsageErrorSchema, 'Not signed in'),
    503: json(UsageErrorSchema, 'No database is configured'),
  },
});

/**
 * Cache-Control for a successful GET /plans. Shaped like GET /axes, but shorter: an admin can
 * change a limit, and readers should see the change within a few minutes.
 */
export const PLANS_CACHE_CONTROL = 'public, max-age=60, stale-while-revalidate=300';

const PlanListSchema = SharedPlanListSchema.extend({
  plans: z.array(PlanSchema.openapi('Plan')),
}).openapi('PlanList');

const plansRoute = createRoute({
  method: 'get',
  path: '/plans',
  tags: ['plans'],
  summary: "Every plan's limits, cheapest first",
  description:
    'Public, no account needed. Admins can change the limits, so clients must not hard-code them.',
  responses: {
    200: {
      description: 'Every plan, in the order free, gold, diamond',
      content: { 'application/json': { schema: PlanListSchema } },
      headers: z.object({
        'Cache-Control': z.string().openapi({
          description: 'Limits change rarely, so clients and shared caches may reuse them briefly',
          example: PLANS_CACHE_CONTROL,
        }),
      }),
    },
    503: json(UsageErrorSchema, 'No database is configured'),
  },
});

/** GET /plans: public, so anyone can compare the plans before signing in. */
export function registerPlansRoute(app: OpenAPIHono, plans?: PlanStore) {
  app.openapi(plansRoute, async (c) => {
    if (!plans) {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: 'unavailable' as const, message: 'No database is configured' }, 503);
    }
    const list = await plans.list();
    c.header('Cache-Control', PLANS_CACHE_CONTROL);
    return c.json({ plans: list }, 200);
  });
}

export function registerUsageRoute(app: OpenAPIHono, plans?: PlanStore) {
  app.use('/me/usage', requireUser);
  app.openapi(usageRoute, async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!plans) {
      return c.json({ error: 'unavailable' as const, message: 'No database is configured' }, 503);
    }
    return c.json(await plans.usage(c.get('user')!.id), 200);
  });

  app.use('/me/sources/*', requireUser);
  app.openapi(removeSourceRoute, async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!plans) {
      return c.json({ error: 'unavailable' as const, message: 'No database is configured' }, 503);
    }
    const userId = c.get('user')!.id;
    await plans.releaseSource(userId, c.req.valid('param').id);
    return c.json(await plans.usage(userId), 200);
  });
}
