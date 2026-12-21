import { createRoute, z, type OpenAPIHono } from '@hono/zod-openapi';
import { PlanUsageSchema } from '@unbiased/shared';

import { requireUser } from '../auth.js';
import type { PlanStore } from './store.js';

const UsageErrorSchema = z
  .object({ error: z.enum(['unauthorized', 'unavailable']), message: z.string() })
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

export function registerUsageRoute(app: OpenAPIHono, plans?: PlanStore) {
  app.use('/me/usage', requireUser);
  app.openapi(usageRoute, async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!plans) {
      return c.json({ error: 'unavailable' as const, message: 'No database is configured' }, 503);
    }
    return c.json(await plans.usage(c.get('user')!.id), 200);
  });
}
