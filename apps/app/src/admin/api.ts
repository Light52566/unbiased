// Admin dashboard calls. Each needs the ADMIN_TOKEN the owner types in; it is kept for the
// browser session only (sessionStorage on web, memory on iOS/Android), never in a build.
import {
  AdminSourceListSchema,
  AdminStatsSchema,
  FeedbackListSchema,
  PlanListSchema,
  PlanReaderListSchema,
  type AdminSource,
  type AdminStats,
  type Feedback,
  type LlmControlUpdate,
  type Plan,
  type PlanGrant,
  type PlanReader,
  type PlanUpdate,
  type StatsPeriod,
} from '@unbiased/shared';
import { Platform } from 'react-native';

import { apiBaseUrl } from '@/api/client';

const TOKEN_KEY = 'unbiased.admin-token';
let memoryToken: string | null = null;

export function readAdminToken(): string | null {
  if (Platform.OS === 'web') {
    try {
      return globalThis.sessionStorage?.getItem(TOKEN_KEY) ?? null;
    } catch {
      return memoryToken;
    }
  }
  return memoryToken;
}

export function writeAdminToken(token: string | null): void {
  memoryToken = token;
  if (Platform.OS !== 'web') return;
  try {
    if (token) globalThis.sessionStorage?.setItem(TOKEN_KEY, token);
    else globalThis.sessionStorage?.removeItem(TOKEN_KEY);
  } catch {
    // Kept in memory for this page only.
  }
}

/** A failed admin call; `status` 401 or 404 means the token is wrong or admin is off. */
export class AdminError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

async function call(token: string, path: string, body?: unknown): Promise<unknown> {
  let res: Response;
  try {
    res = await globalThis.fetch(`${apiBaseUrl.replace(/\/+$/, '')}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new AdminError(`Network error for ${path}`);
  }
  if (!res.ok) throw new AdminError(`${path} answered ${res.status}`, res.status);
  return res.json();
}

export const adminApi = {
  stats: async (token: string, period: StatsPeriod): Promise<AdminStats> =>
    AdminStatsSchema.parse(await call(token, `/admin/stats?period=${period}`)),
  updateLlm: async (token: string, update: LlmControlUpdate): Promise<AdminStats> =>
    AdminStatsSchema.parse(await call(token, '/admin/llm-control', update)),
  sources: async (token: string): Promise<AdminSource[]> =>
    AdminSourceListSchema.parse(await call(token, '/admin/sources')).sources,
  setSourcesActive: async (token: string, ids: string[], active: boolean): Promise<void> => {
    await call(token, '/admin/sources/active', { ids, active });
  },
  setSourcesFree: async (token: string, ids: string[], inFreePlan: boolean): Promise<void> => {
    await call(token, '/admin/sources/free-plan', { ids, inFreePlan });
  },
  plans: async (token: string): Promise<Plan[]> =>
    PlanListSchema.parse(await call(token, '/admin/plans')).plans,
  updatePlan: async (token: string, update: PlanUpdate): Promise<Plan[]> =>
    PlanListSchema.parse(await call(token, '/admin/plans', update)).plans,
  planReaders: async (token: string): Promise<PlanReader[]> =>
    PlanReaderListSchema.parse(await call(token, '/admin/plan-readers')).readers,
  /** Throws AdminError 404 when no account has the email. */
  grantPlan: async (token: string, grant: PlanGrant): Promise<PlanReader[]> =>
    PlanReaderListSchema.parse(await call(token, '/admin/plan-readers', grant)).readers,
  /** Readers' feedback, newest first: the newest `limit` messages (the API allows 1 to 1000). */
  feedback: async (token: string, limit: number): Promise<Feedback[]> =>
    FeedbackListSchema.parse(await call(token, `/admin/feedback?limit=${limit}`)).feedback,
};
