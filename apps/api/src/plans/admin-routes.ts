import type { OpenAPIHono } from '@hono/zod-openapi';
import { PlanGrantSchema, PlanUpdateSchema, SourceFreePlanUpdateSchema } from '@unbiased/shared';
import type { Context } from 'hono';
import type { z } from 'zod';

import type { PlanStore } from './store.js';

async function readBody<T extends z.ZodType>(
  c: Context,
  schema: T,
): Promise<z.output<T> | undefined> {
  const body = schema.safeParse(await c.req.json().catch(() => undefined));
  return body.success ? body.data : undefined;
}

const invalid = { error: 'invalid_request' as const, message: 'Invalid update' };

/**
 * The admin dashboard's plan controls. Register after registerAdminRoutes: its guard on
 * `/admin/*` checks the token and answers 503 without a database.
 */
export function registerPlanAdminRoutes(app: OpenAPIHono, plans: PlanStore): void {
  app.get('/admin/plans', async (c) => c.json({ plans: await plans.list() }, 200));

  app.post('/admin/plans', async (c) => {
    const update = await readBody(c, PlanUpdateSchema);
    if (!update) return c.json(invalid, 400);
    await plans.update(update);
    return c.json({ plans: await plans.list() }, 200);
  });

  app.get('/admin/plan-readers', async (c) => c.json({ readers: await plans.readers() }, 200));

  // The email travels in the body, so it stays out of access logs.
  app.post('/admin/plan-readers', async (c) => {
    const grant = await readBody(c, PlanGrantSchema);
    if (!grant) return c.json(invalid, 400);
    if (!(await plans.grant(grant))) {
      return c.json({ error: 'not_found' as const, message: 'No account has this email' }, 404);
    }
    return c.json({ readers: await plans.readers() }, 200);
  });

  app.post('/admin/sources/free-plan', async (c) => {
    const body = await readBody(c, SourceFreePlanUpdateSchema);
    if (!body) return c.json(invalid, 400);
    return c.json({ updated: await plans.setInFreePlan(body.ids, body.inFreePlan) }, 200);
  });
}
