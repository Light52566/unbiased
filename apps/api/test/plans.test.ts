// GET /plans request handling without a database. PlanStore.list is covered against
// Postgres in plans.db.test.ts.
import { describe, expect, it } from 'vitest';
// Load the app first: it extends zod with `.openapi()` before the shared schemas are built.
import { createApp } from '../src/app.js';
import { PLANS_CACHE_CONTROL } from '../src/plans/routes.js';
import type { PlanStore } from '../src/plans/store.js';
import { PlanListSchema, type Plan } from '@unbiased/shared';

const limits: Plan[] = [
  { id: 'free', snippetWordsPerMonth: 2000, customSources: 1, allSources: false },
  { id: 'gold', snippetWordsPerMonth: 20000, customSources: 5, allSources: true },
  { id: 'diamond', snippetWordsPerMonth: 100000, customSources: 25, allSources: true },
];

function appWith(list: () => Plan[]) {
  const plans = { list: async () => list() } as unknown as PlanStore;
  return createApp({ version: 'test', checkDb: async () => 'ok', plans });
}

describe('GET /plans', () => {
  it('answers every plan without an account, in PLAN_IDS order', async () => {
    const res = await appWith(() => limits).request('/plans');
    expect(res.status).toBe(200);
    expect(PlanListSchema.parse(await res.json())).toEqual({ plans: limits });
  });

  it('reads the limits on every request, so an admin change shows', async () => {
    let current = limits;
    const app = appWith(() => current);
    await app.request('/plans');
    current = limits.map((p) => (p.id === 'gold' ? { ...p, customSources: 9 } : p));
    const body = PlanListSchema.parse(await (await app.request('/plans')).json());
    expect(body.plans.find((p) => p.id === 'gold')?.customSources).toBe(9);
  });

  it('lets clients and shared caches reuse a 200 briefly', async () => {
    const res = await appWith(() => limits).request('/plans');
    expect(res.headers.get('cache-control')).toBe(PLANS_CACHE_CONTROL);
    expect(PLANS_CACHE_CONTROL).toMatch(/^public, max-age=\d+, stale-while-revalidate=\d+$/);
  });

  it('answers 503 when no database is configured', async () => {
    const bare = createApp({ version: 'test', checkDb: async () => 'unconfigured' });
    const res = await bare.request('/plans');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'unavailable' });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('is described in the OpenAPI document', async () => {
    const doc = (await (await appWith(() => limits).request('/openapi.json')).json()) as {
      paths: Record<string, { get?: { responses?: Record<string, unknown> } }>;
      components: { schemas: Record<string, unknown> };
    };
    expect(Object.keys(doc.paths['/plans']?.get?.responses ?? {}).sort()).toEqual(['200', '503']);
    expect(doc.components.schemas.PlanList).toBeDefined();
  });
});
