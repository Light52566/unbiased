// Admin dashboard routes without a database. The SQL is covered in admin.db.test.ts.
import { describe, expect, it, vi } from 'vitest';
// Load the app first: it extends zod with `.openapi()` before the shared schemas are built.
import { createApp } from '../src/app.js';
import {
  DEFAULT_SPEND_SHARES,
  isAdmin,
  llmState,
  spendSharesFromEnv,
  trackActiveClients,
  type AdminDeps,
} from '../src/admin.js';
import { periodStart, type AdminStore, type StatsSnapshot } from '../src/admin-store.js';
import { AdminSourceListSchema, AdminStatsSchema, CLIENT_ID_HEADER } from '@unbiased/shared';

const TOKEN = 'test-admin-token-0123456789abcdef';
const NOW = new Date('2026-12-11T10:00:00Z');

function fakeStore(snapshot: Partial<StatsSnapshot> = {}) {
  const control = { enabled: true, dailyBudgetUsd: null as number | null };
  const store: AdminStore & { queries: unknown[]; active: Map<string, boolean> } = {
    queries: [],
    active: new Map([['6f1c2a0e-1b7d-4c3a-9a51-2f0c8d6e7b11', true]]),
    async stats(query) {
      store.queries.push(query);
      return {
        control: { ...control },
        todaySpentUsd: 0.4,
        lastCallAt: '2026-12-11T09:55:00.000Z',
        totals: {
          costUsd: 3.2,
          calls: 120,
          inputTokens: 90_000,
          outputTokens: 20_000,
          articlesFetched: 400,
          articlesScored: 310,
          articlesLlmScored: 300,
          activeUsers: 12,
        },
        models: [],
        purposes: [
          { purpose: 'snippet', calls: 2, inputTokens: 200, outputTokens: 20, costUsd: 0.1 },
          { purpose: 'story', calls: 8, inputTokens: 800, outputTokens: 80, costUsd: 0.4 },
        ],
        modelCosts: [],
        buckets: [
          {
            start: '2026-12-09',
            costUsd: 1,
            inputTokens: 10,
            outputTokens: 2,
            articlesScored: 5,
            activeUsers: 3,
            fetchesOk: 40,
            fetchesFailed: 6,
            fetchesSkipped: 2,
          },
        ],
        failingSources: [],
        ...snapshot,
      };
    },
    async updateControl(update) {
      if (update.enabled !== undefined) control.enabled = update.enabled;
      if (update.dailyBudgetUsd !== undefined) control.dailyBudgetUsd = update.dailyBudgetUsd;
      return { ...control };
    },
    async recordClient() {},
    async listSources() {
      return [...store.active].map(([id, active]) => ({
        id,
        name: 'Haber',
        url: 'https://haber.example.com.tr/',
        country: 'TR',
        language: 'tr',
        hasFeed: true,
        active,
        orphaned: false,
        isCurated: true,
        inFreePlan: true,
        articlesLast7Days: 4,
        lastFetchedAt: null,
      }));
    },
    async setSourcesActive(ids, active) {
      const known = ids.filter((id) => store.active.has(id));
      for (const id of known) store.active.set(id, active);
      return known.length;
    },
  };
  return store;
}

function appWith(store: AdminStore, overrides: Partial<AdminDeps> = {}) {
  return createApp({
    version: 'test',
    checkDb: async () => 'ok',
    admin: {
      token: TOKEN,
      store,
      envBudgetUsd: 1,
      geminiBudgetShare: 0.5,
      providers: { anthropic: true, gemini: true },
      now: () => NOW,
      ...overrides,
    },
  });
}
const auth = { authorization: `Bearer ${TOKEN}` };

describe('admin routes', () => {
  it('answer 404 when no admin token is configured', async () => {
    const res = await appWith(fakeStore(), { token: undefined }).request('/admin/stats', {
      headers: auth,
    });
    expect(res.status).toBe(404);
  });

  it('answer 404 for a token too short to be safe', async () => {
    const app = appWith(fakeStore(), { token: 'short' });
    const res = await app.request('/admin/stats', { headers: { authorization: 'Bearer short' } });
    expect(res.status).toBe(404);
  });

  it('answer 401 without the right token', async () => {
    const app = appWith(fakeStore());
    expect((await app.request('/admin/stats')).status).toBe(401);
    const wrong = await app.request('/admin/stats', { headers: { authorization: 'Bearer nope' } });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get('cache-control')).toBe('no-store');
  });

  it('rate limits admin requests per client', async () => {
    const app = appWith(fakeStore(), { rateLimit: { limit: 2, clientKey: () => 'one' } });
    for (let i = 0; i < 2; i++) expect((await app.request('/admin/stats')).status).toBe(401);
    expect((await app.request('/admin/stats', { headers: auth })).status).toBe(429);
  });

  it('serve stats with the budget in force and the provider keys as booleans only', async () => {
    const store = fakeStore();
    const res = await appWith(store).request('/admin/stats?period=week', { headers: auth });
    expect(res.status).toBe(200);
    const body = AdminStatsSchema.parse(await res.json());
    expect(store.queries).toEqual([{ from: '2026-12-05', today: '2026-12-11', bucket: 'day' }]);
    expect(body.llm).toMatchObject({
      enabled: true,
      state: 'active',
      dailyBudgetUsd: 1,
      budgetSource: 'env',
      providers: { anthropic: true, gemini: true },
    });
    // Every day of the week, with zeros where there is no data.
    expect(body.series.map((p) => p.start)).toEqual([
      '2026-12-05',
      '2026-12-06',
      '2026-12-07',
      '2026-12-08',
      '2026-12-09',
      '2026-12-10',
      '2026-12-11',
    ]);
    expect(body.series[4]?.articlesScored).toBe(5);
    expect(body.series[0]?.articlesScored).toBe(0);
    expect(JSON.stringify(body)).not.toMatch(/sk-|api_key/i);
  });

  it('show the spend alert and the paused tiers for today’s spend (#315)', async () => {
    const tiersAt = async (todaySpentUsd: number, overrides: Partial<AdminDeps> = {}) => {
      const app = appWith(fakeStore({ todaySpentUsd }), overrides);
      const res = await app.request('/admin/stats', { headers: auth });
      return AdminStatsSchema.parse(await res.json()).llm.tiers;
    };
    expect(await tiersAt(0.4)).toEqual({
      alertShare: 0.8,
      customSourcesShare: 0.9,
      snippetsShare: 0.95,
      alert: false,
      paused: [],
    });
    expect(await tiersAt(0.8)).toMatchObject({ alert: true, paused: [] });
    expect((await tiersAt(0.9)).paused).toEqual(['custom_sources']);
    expect((await tiersAt(0.95)).paused).toEqual(['custom_sources', 'snippets']);
    expect((await tiersAt(1)).paused).toEqual(['custom_sources', 'snippets', 'curated']);
    const shares = { alert: 0.5, customSources: 0.6, snippets: 0.7 };
    expect(await tiersAt(0.6, { spendShares: shares })).toMatchObject({
      alertShare: 0.5,
      alert: true,
      paused: ['custom_sources'],
    });
    // No budget, no tiers.
    expect(await tiersAt(50, { envBudgetUsd: null })).toMatchObject({ alert: false, paused: [] });
  });

  it('read the share env vars and fall back to the defaults on bad values (#315)', () => {
    const warn = vi.fn();
    expect(spendSharesFromEnv({}, warn)).toEqual(DEFAULT_SPEND_SHARES);
    expect(
      spendSharesFromEnv(
        { LLM_ALERT_SHARE: '0.5', LLM_CUSTOM_SOURCES_SHARE: '1', LLM_SNIPPETS_SHARE: ' ' },
        warn,
      ),
    ).toEqual({ alert: 0.5, customSources: 1, snippets: DEFAULT_SPEND_SHARES.snippets });
    expect(warn).not.toHaveBeenCalled();
    for (const bad of ['90%', 'abc', '0', '-0.2', '1.5', 'Infinity']) {
      expect(spendSharesFromEnv({ LLM_CUSTOM_SOURCES_SHARE: bad }, warn).customSources).toBe(
        DEFAULT_SPEND_SHARES.customSources,
      );
    }
    expect(warn).toHaveBeenCalledTimes(6);
    expect(warn.mock.calls[0]?.[0]).toContain('LLM_CUSTOM_SOURCES_SHARE="90%"');
  });

  it('bucket year and all-time stats by month', async () => {
    const month = { start: '2026-12-01', costUsd: 1, inputTokens: 10, outputTokens: 2 };
    const fetches = { fetchesOk: 0, fetchesFailed: 0, fetchesSkipped: 0 };
    const store = fakeStore({
      buckets: [{ ...month, ...fetches, articlesScored: 5, activeUsers: 3 }],
    });
    const res = await appWith(store).request('/admin/stats?period=all', { headers: auth });
    const body = AdminStatsSchema.parse(await res.json());
    expect(body.bucket).toBe('month');
    expect(body.from).toBeNull();
    expect(body.series.map((p) => p.start)).toEqual(['2026-12-01']);
    expect(body.series[0]?.activeUsers).toBe(3);
  });

  it('serve fetch counts per bucket, with zeros on days without fetches, and failing sources', async () => {
    const failing = {
      id: '6f1c2a0e-1b7d-4c3a-9a51-2f0c8d6e7b11',
      name: 'Örnek Haber',
      country: 'TR',
      failed: 6,
      fetches: 48,
      lastStatus: 'timeout',
      lastError: 'read timed out',
    };
    const store = fakeStore({ failingSources: [failing] });
    const res = await appWith(store).request('/admin/stats?period=week', { headers: auth });
    const body = AdminStatsSchema.parse(await res.json());
    expect(body.series[4]).toMatchObject({
      start: '2026-12-09',
      fetchesOk: 40,
      fetchesFailed: 6,
      fetchesSkipped: 2,
    });
    expect(body.series[0]).toMatchObject({ fetchesOk: 0, fetchesFailed: 0, fetchesSkipped: 0 });
    expect(body.failingSources).toEqual([failing]);
  });

  it('reject an unknown period', async () => {
    const res = await appWith(fakeStore()).request('/admin/stats?period=decade', {
      headers: auth,
    });
    expect(res.status).toBe(400);
  });

  it('switch LLM scoring off and set the budget', async () => {
    const app = appWith(fakeStore());
    const post = (body: unknown) =>
      app.request('/admin/llm-control', {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const off = AdminStatsSchema.parse(await (await post({ enabled: false })).json());
    expect(off.llm).toMatchObject({ enabled: false, state: 'off' });
    const budget = AdminStatsSchema.parse(await (await post({ dailyBudgetUsd: 0.25 })).json());
    expect(budget.llm).toMatchObject({
      enabled: false,
      dailyBudgetUsd: 0.25,
      budgetSource: 'dashboard',
    });
    const back = AdminStatsSchema.parse(await (await post({ dailyBudgetUsd: null })).json());
    expect(back.llm).toMatchObject({ dailyBudgetUsd: 1, budgetSource: 'env' });
    expect((await post({ dailyBudgetUsd: -1 })).status).toBe(400);
    expect((await post({ apiKey: 'x' })).status).toBe(400);
  });

  it('list sources and switch them off and on', async () => {
    const store = fakeStore();
    const app = appWith(store);
    const id = '6f1c2a0e-1b7d-4c3a-9a51-2f0c8d6e7b11';
    const list = AdminSourceListSchema.parse(
      await (await app.request('/admin/sources', { headers: auth })).json(),
    );
    expect(list.sources).toMatchObject([{ id, active: true }]);
    const res = await app.request('/admin/sources/active', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [id], active: false }),
    });
    expect(await res.json()).toEqual({ updated: 1 });
    expect(store.active.get(id)).toBe(false);
    const bad = await app.request('/admin/sources/active', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ ids: ['not-a-uuid'], active: false }),
    });
    expect(bad.status).toBe(400);
  });
});

describe('admin helpers', () => {
  it('compare tokens exactly', () => {
    expect(isAdmin(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(isAdmin(`bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(isAdmin(`Bearer ${TOKEN}x`, TOKEN)).toBe(false);
    expect(isAdmin(TOKEN, TOKEN)).toBe(false);
    expect(isAdmin(undefined, TOKEN)).toBe(false);
  });

  it('derive the LLM state', () => {
    const on = { enabled: true, dailyBudgetUsd: null };
    const keys = { anthropic: true, gemini: false };
    const recent = '2026-12-11T09:50:00Z';
    expect(llmState({ ...on, enabled: false }, 1, 0, recent, keys, NOW)).toBe('off');
    expect(llmState(on, 1, 0, recent, { anthropic: false, gemini: false }, NOW)).toBe('no_key');
    expect(llmState(on, 1, 1, recent, keys, NOW)).toBe('budget_reached');
    expect(llmState(on, null, 99, recent, keys, NOW)).toBe('active');
    expect(llmState(on, 1, 0, '2026-12-11T09:00:00Z', keys, NOW)).toBe('idle');
  });

  it('start each period on the right UTC day', () => {
    expect(periodStart('day', '2026-12-11')).toBe('2026-12-11');
    expect(periodStart('month', '2026-03-01')).toBe('2026-01-31');
    expect(periodStart('year', '2026-12-11')).toBe('2025-12-12');
    expect(periodStart('all', '2026-12-11')).toBeNull();
  });
});

describe('active clients', () => {
  const ID = '0b9a6c4e-5f3d-4e2a-8c1b-7d6e5f4a3b2c';

  it('records a hashed install id once per day, never the raw id', async () => {
    const record = vi.fn(async () => {});
    const app = createApp({
      version: 'test',
      checkDb: async () => 'ok',
      listFeed: async () => ({ items: [], nextCursor: null }),
      recordClient: record,
    });
    for (let i = 0; i < 3; i++) {
      await app.request('/feed', { headers: { [CLIENT_ID_HEADER]: ID } });
    }
    await app.request('/feed', { headers: { [CLIENT_ID_HEADER]: 'not-a-uuid' } });
    await app.request('/feed');
    expect(record).toHaveBeenCalledTimes(1);
    const [day, hash] = record.mock.calls[0] as unknown as [string, string];
    expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(ID.replaceAll('-', ''));
  });

  it('counts an install from POST /ping, which the CDN never caches (#875)', async () => {
    const record = vi.fn(async () => {});
    const app = createApp({
      version: 'test',
      checkDb: async () => 'ok',
      listFeed: async () => ({ items: [], nextCursor: null }),
      recordClient: record,
    });
    const ping = await app.request('/ping', {
      method: 'POST',
      headers: { [CLIENT_ID_HEADER]: ID },
    });
    expect(ping.status).toBe(204);
    expect(ping.headers.get('cache-control')).toBe('private, no-store');
    // A later feed read the same day (a cache miss) doesn't count the install twice.
    await app.request('/feed', { headers: { [CLIENT_ID_HEADER]: ID } });
    await app.request('/ping', { method: 'POST', headers: { [CLIENT_ID_HEADER]: 'nope' } });
    expect((await app.request('/ping', { method: 'POST' })).status).toBe(204);
    expect(record).toHaveBeenCalledTimes(1);
    expect((record.mock.calls[0] as unknown as [string, string])[1]).toMatch(/^[0-9a-f]{64}$/);
  });

  it('counts the same install again on the next day', async () => {
    let now = new Date('2026-12-11T23:59:00Z');
    const record = vi.fn(async () => {});
    const middleware = trackActiveClients(record, () => now);
    const ctx = (status: number) =>
      ({ req: { header: () => ID }, res: { status } }) as unknown as Parameters<
        typeof middleware
      >[0];
    await middleware(ctx(200), async () => {});
    await middleware(ctx(200), async () => {});
    now = new Date('2026-12-12T00:01:00Z');
    await middleware(ctx(200), async () => {});
    await middleware(ctx(500), async () => {});
    expect(record.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['2026-12-11', '2026-12-12']);
  });

  it('counts only v4 install ids of the right length (#931)', async () => {
    const record = vi.fn(async () => {});
    const middleware = trackActiveClients(record);
    const send = (id: string) =>
      middleware(
        { req: { header: () => id }, res: { status: 200 } } as unknown as Parameters<
          typeof middleware
        >[0],
        async () => {},
      );
    for (const bad of [
      '0b9a6c4e-5f3d-1e2a-8c1b-7d6e5f4a3b2c', // v1
      '0b9a6c4e-5f3d-4e2a-cc1b-7d6e5f4a3b2c', // wrong variant
      '00000000-0000-0000-0000-000000000000',
      `{${ID}}`,
      ` ${ID}`,
      `${ID}0`,
      ID.replaceAll('-', ''),
      'x'.repeat(10_000),
    ]) {
      await send(bad);
    }
    expect(record).not.toHaveBeenCalled();
    await send(ID.toUpperCase());
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('drops a burst of new install ids from one address, not from others (#931)', async () => {
    const record = vi.fn(async () => {});
    const app = createApp({
      version: 'test',
      checkDb: async () => 'ok',
      listFeed: async () => ({ items: [], nextCursor: null }),
      recordClient: record,
      newClientsRateLimit: { limit: 3, clientKey: (c) => c.req.header('x-test-ip') ?? 'none' },
    });
    const ping = (ip: string, id: string) =>
      app.request('/ping', {
        method: 'POST',
        headers: { [CLIENT_ID_HEADER]: id, 'x-test-ip': ip },
      });
    const ids = Array.from(
      { length: 10 },
      (_, i) => `${ID.slice(0, -2)}${String(i).padStart(2, '0')}`,
    );
    for (const id of ids) {
      expect((await ping('198.51.100.1', id)).status).toBe(204); // Never fails the request.
    }
    expect(record).toHaveBeenCalledTimes(3);
    // An install already counted today is not a new one and costs nothing.
    await ping('198.51.100.1', ids[0]!);
    expect(record).toHaveBeenCalledTimes(3);
    // Another address has its own budget.
    await ping('198.51.100.2', ids[9]!);
    expect(record).toHaveBeenCalledTimes(4);
  });

  it('counts a dropped install once its address has budget again', async () => {
    let now = new Date('2026-12-11T10:00:00Z');
    const record = vi.fn(async () => {});
    const middleware = trackActiveClients(record, () => now, {
      limit: 1,
      windowMs: 60_000,
      clientKey: () => '198.51.100.1',
    });
    const send = (id: string) =>
      middleware(
        { req: { header: () => id }, res: { status: 200 } } as unknown as Parameters<
          typeof middleware
        >[0],
        async () => {},
      );
    const other = `${ID.slice(0, -1)}d`;
    await send(ID);
    await send(other); // Over the budget: dropped.
    expect(record).toHaveBeenCalledTimes(1);
    now = new Date('2026-12-11T10:01:01Z');
    await send(other);
    expect(record).toHaveBeenCalledTimes(2);
  });
});
