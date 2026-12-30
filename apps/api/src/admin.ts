import { createHash, timingSafeEqual } from 'node:crypto';

import {
  AdminStatsSchema,
  CLIENT_ID_HEADER,
  INSTALL_ID_PATTERN,
  LlmControlUpdateSchema,
  SPEND_TIERS,
  SourceActiveUpdateSchema,
  StatsPeriodSchema,
  type AdminStats,
  type LlmSpendTiers,
  type LlmState,
  type SpendTier,
  type StatsPeriod,
} from '@unbiased/shared';
import type { OpenAPIHono } from '@hono/zod-openapi';
import type { Context, MiddlewareHandler } from 'hono';

import { periodStart, type AdminStore, type LlmControlRow } from './admin-store.js';
import {
  clientAddress,
  memoryStore,
  rateLimit,
  type RateLimitOptions,
  type RateLimitStore,
} from './rate-limit.js';

/**
 * Admin dashboard routes (GET /admin/stats, POST /admin/llm-control, GET /admin/sources,
 * POST /admin/sources/active). They are left out of
 * the public OpenAPI document and answer 404 unless ADMIN_TOKEN is set; each request needs
 * `Authorization: Bearer <ADMIN_TOKEN>`. Provider keys stay in the server's env: the
 * dashboard only learns whether each one is set.
 */
export interface AdminDeps {
  /** ADMIN_TOKEN. Unset or shorter than MIN_ADMIN_TOKEN_LENGTH: admin routes are off. */
  token?: string;
  store?: AdminStore;
  /** LLM_DAILY_BUDGET_USD, the budget when the dashboard sets none. */
  envBudgetUsd: number | null;
  /** GEMINI_BUDGET_SHARE. */
  geminiBudgetShare: number;
  /** LLM_ALERT_SHARE, LLM_CUSTOM_SOURCES_SHARE and LLM_SNIPPETS_SHARE (#315). */
  spendShares?: SpendShares;
  providers: { anthropic: boolean; gemini: boolean };
  /** Per-client limit on admin requests (wrong tokens included). Default 30 a minute. */
  rateLimit?: Partial<Pick<RateLimitOptions, 'limit' | 'windowMs' | 'clientKey'>>;
  now?: () => Date;
}

export interface SpendShares {
  alert: number;
  customSources: number;
  snippets: number;
}

/** The worker's defaults (services/worker/src/worker/config.py). */
export const DEFAULT_SPEND_SHARES: SpendShares = { alert: 0.8, customSources: 0.9, snippets: 0.95 };

/** A share env var: a number in (0, 1], else the default (the worker refuses such values). */
function shareFromEnv(
  name: string,
  raw: string | undefined,
  fallback: number,
  warn: (message: string) => void,
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (Number.isFinite(value) && value > 0 && value <= 1) return value;
  warn(`${name}=${JSON.stringify(raw)} is not a share in (0, 1]; using ${fallback}`);
  return fallback;
}

/** LLM_ALERT_SHARE, LLM_CUSTOM_SOURCES_SHARE and LLM_SNIPPETS_SHARE, checked (#315). */
export function spendSharesFromEnv(
  env: Record<string, string | undefined>,
  warn: (message: string) => void = console.warn,
): SpendShares {
  return {
    alert: shareFromEnv('LLM_ALERT_SHARE', env.LLM_ALERT_SHARE, DEFAULT_SPEND_SHARES.alert, warn),
    customSources: shareFromEnv(
      'LLM_CUSTOM_SOURCES_SHARE',
      env.LLM_CUSTOM_SOURCES_SHARE,
      DEFAULT_SPEND_SHARES.customSources,
      warn,
    ),
    snippets: shareFromEnv(
      'LLM_SNIPPETS_SHARE',
      env.LLM_SNIPPETS_SHARE,
      DEFAULT_SPEND_SHARES.snippets,
      warn,
    ),
  };
}

/** The spend tiers in force for today's spend: the alert and what is paused (#315). */
export function spendTiers(
  shares: SpendShares,
  budgetUsd: number | null,
  todaySpentUsd: number,
): LlmSpendTiers {
  const reached = (share: number) => budgetUsd !== null && todaySpentUsd >= budgetUsd * share;
  const pauseAt: Record<SpendTier, number> = {
    custom_sources: shares.customSources,
    snippets: shares.snippets,
    curated: 1,
  };
  return {
    alertShare: shares.alert,
    customSourcesShare: shares.customSources,
    snippetsShare: shares.snippets,
    alert: reached(shares.alert),
    paused: SPEND_TIERS.filter((tier) => reached(pauseAt[tier])),
  };
}

export const MIN_ADMIN_TOKEN_LENGTH = 24;
/** A provider call this recent counts as `active`. */
export const ACTIVE_WINDOW_MS = 15 * 60_000;

const digest = (value: string) => createHash('sha256').update(value).digest();

/** Constant-time check of an `Authorization` header against the token. */
export function isAdmin(header: string | undefined, token: string): boolean {
  const presented = header?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (!presented) return false;
  return timingSafeEqual(digest(presented), digest(token));
}

export function llmState(
  control: LlmControlRow,
  budgetUsd: number | null,
  todaySpentUsd: number,
  lastCallAt: string | null,
  providers: AdminDeps['providers'],
  now: Date,
): LlmState {
  if (!control.enabled) return 'off';
  if (!providers.anthropic && !providers.gemini) return 'no_key';
  if (budgetUsd !== null && todaySpentUsd >= budgetUsd) return 'budget_reached';
  if (lastCallAt && now.getTime() - Date.parse(lastCallAt) < ACTIVE_WINDOW_MS) return 'active';
  return 'idle';
}

/** Every bucket start from `from` (or the first bucket with data) to today. */
function bucketStarts(from: string | null, today: string, bucket: 'day' | 'month', first?: string) {
  const startOf = (d: string) => (bucket === 'month' ? `${d.slice(0, 7)}-01` : d);
  const begin = from ?? first;
  if (!begin) return [];
  const out: string[] = [];
  const cursor = new Date(`${startOf(begin)}T00:00:00Z`);
  const end = startOf(today);
  // Safety stop only, never reached by the offered periods: the longest daily series is
  // `month` (30 buckets) and `year` (12-13) and `all` are monthly, so even data back to
  // 1950 stays under 1000. It keeps a bad `first` date from looping without end.
  while (out.length < 1000) {
    const start = cursor.toISOString().slice(0, 10);
    if (start > end) break;
    out.push(start);
    if (bucket === 'month') cursor.setUTCMonth(cursor.getUTCMonth() + 1);
    else cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

export async function buildStats(
  deps: AdminDeps & { store: AdminStore },
  period: StatsPeriod,
): Promise<AdminStats> {
  const now = deps.now?.() ?? new Date();
  const today = now.toISOString().slice(0, 10);
  const from = periodStart(period, today);
  const bucket = period === 'year' || period === 'all' ? 'month' : 'day';
  const snap = await deps.store.stats({ from, today, bucket });

  const dashboardBudget = snap.control.dailyBudgetUsd;
  const budget = dashboardBudget ?? deps.envBudgetUsd;
  const empty = {
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    articlesScored: 0,
    activeUsers: 0,
    fetchesOk: 0,
    fetchesFailed: 0,
    fetchesSkipped: 0,
  };
  const byStart = new Map(snap.buckets.map((b) => [b.start, b]));
  const series = bucketStarts(from, today, bucket, snap.buckets[0]?.start).map(
    (start) => byStart.get(start) ?? { start, ...empty },
  );

  return AdminStatsSchema.parse({
    period,
    from,
    to: today,
    bucket,
    llm: {
      enabled: snap.control.enabled,
      state: llmState(
        snap.control,
        budget,
        snap.todaySpentUsd,
        snap.lastCallAt,
        deps.providers,
        now,
      ),
      dailyBudgetUsd: budget,
      budgetSource: dashboardBudget !== null ? 'dashboard' : budget !== null ? 'env' : 'none',
      envBudgetUsd: deps.envBudgetUsd,
      geminiBudgetShare: deps.geminiBudgetShare,
      tiers: spendTiers(deps.spendShares ?? DEFAULT_SPEND_SHARES, budget, snap.todaySpentUsd),
      todaySpentUsd: snap.todaySpentUsd,
      lastCallAt: snap.lastCallAt,
      providers: deps.providers,
    },
    totals: snap.totals,
    models: snap.models,
    purposes: snap.purposes,
    modelCosts: snap.modelCosts,
    series,
    failingSources: snap.failingSources,
  });
}

const notFound = { error: 'not_found' as const, message: 'Not found' };

export function registerAdminRoutes(app: OpenAPIHono, deps: AdminDeps): void {
  const { token, store } = deps;
  const enabled = !!token && token.length >= MIN_ADMIN_TOKEN_LENGTH;

  app.use(
    '/admin/*',
    rateLimit({
      limit: deps.rateLimit?.limit ?? 30,
      windowMs: deps.rateLimit?.windowMs ?? 60_000,
      clientKey: deps.rateLimit?.clientKey ?? clientAddress(false),
    }),
  );
  const guard: MiddlewareHandler = async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (!enabled || !token) return c.json(notFound, 404);
    if (!isAdmin(c.req.header('authorization'), token)) {
      return c.json({ error: 'unauthorized' as const, message: 'Admin token required' }, 401);
    }
    if (!store) {
      return c.json({ error: 'unavailable' as const, message: 'No database is configured' }, 503);
    }
    await next();
  };
  app.use('/admin/*', guard);

  app.get('/admin/stats', async (c) => {
    const period = StatsPeriodSchema.safeParse(c.req.query('period') ?? 'week');
    if (!period.success) {
      return c.json({ error: 'invalid_request' as const, message: 'Invalid period' }, 400);
    }
    return c.json(await buildStats({ ...deps, store: store! }, period.data), 200);
  });

  app.post('/admin/llm-control', async (c) => {
    const body = LlmControlUpdateSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) {
      return c.json({ error: 'invalid_request' as const, message: 'Invalid update' }, 400);
    }
    await store!.updateControl(body.data);
    return c.json(await buildStats({ ...deps, store: store! }, 'day'), 200);
  });

  app.get('/admin/sources', async (c) => c.json({ sources: await store!.listSources() }, 200));

  app.post('/admin/sources/active', async (c) => {
    const body = SourceActiveUpdateSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) {
      return c.json({ error: 'invalid_request' as const, message: 'Invalid update' }, 400);
    }
    const updated = await store!.setSourcesActive(body.data.ids, body.data.active);
    return c.json({ updated }, 200);
  });
}

const MAX_SEEN = 100_000;

/** Install ids one client address may add to the active-user count per window (#931). */
export const DEFAULT_NEW_CLIENTS_LIMIT = 30;
export const DEFAULT_NEW_CLIENTS_WINDOW_MS = 60 * 60_000;

/** Caps how many install ids not yet seen today one client address can have counted. */
export interface NewClientsLimit {
  limit: number;
  windowMs: number;
  /** The client address (as the other limiters key on it). */
  clientKey: (c: Context) => string;
  /** Shared counter store (Redis in production). Default: this process's memory. */
  store?: RateLimitStore;
}

/**
 * Counts the app install behind a GET /feed or POST /ping as active today: the random
 * install id in the `x-unbiased-client` header (a v4 UUID, else ignored) is hashed and stored
 * once per UTC day. With `newClients`, an address that sends more new ids than its budget
 * (a script inventing ids) has the extra ones dropped until its window resets. Runs after the
 * response is built and never fails the request.
 */
export function trackActiveClients(
  record: AdminStore['recordClient'],
  now: () => Date = () => new Date(),
  newClients?: NewClientsLimit,
): MiddlewareHandler {
  let seenDay = '';
  const seen = new Set<string>();
  const store = newClients?.store ?? memoryStore({ now: () => now().getTime() });
  return async (c, next) => {
    await next();
    const id = c.req.header(CLIENT_ID_HEADER);
    if (!id || !INSTALL_ID_PATTERN.test(id) || c.res.status >= 400) return;
    const day = now().toISOString().slice(0, 10);
    if (day !== seenDay || seen.size >= MAX_SEEN) {
      seen.clear();
      seenDay = day;
    }
    const hash = createHash('sha256').update(id.toLowerCase()).digest('hex');
    if (seen.has(hash)) return;
    seen.add(hash); // Before any await, so concurrent requests with this id count it once.
    if (newClients) {
      const key = `active-clients:new:${newClients.clientKey(c)}`;
      const over = await store
        .hit(key, newClients.windowMs)
        .then(({ count }) => count > newClients.limit)
        .catch(() => false); // A failing store must not stop the count.
      if (over) {
        seen.delete(hash); // Counted later if it is a real install that keeps coming back.
        return;
      }
    }
    record(day, hash).catch((error: unknown) => {
      seen.delete(hash);
      console.warn('could not record an active client', error);
    });
  };
}
