import postgres, { type ISql } from 'postgres';
import type { DbStatus, WorkerStatus } from './app.js';

export type Sql = ReturnType<typeof postgres>;

/** What runs a query: the pool or a transaction from `sql.begin`. */
export type Queryable = ISql;

/** One small pool per process. Returns undefined when DATABASE_URL is unset. */
export function connect(url = process.env.DATABASE_URL): Sql | undefined {
  if (!url) return undefined;
  return postgres(url, { max: 5, connect_timeout: 5, idle_timeout: 30 });
}

/** Default for WORKER_HEARTBEAT_MAX_AGE_MINUTES: six of the worker's 5-minute fetch runs. */
export const WORKER_HEARTBEAT_MAX_AGE_MINUTES_DEFAULT = 30;

/**
 * Worker probe for GET /health/worker: how long ago the newest `worker_heartbeats` row was
 * written (by the database's clock, which also stamps the rows). `never_run` when there is
 * none yet (fresh install), `unknown` when the database cannot be read. Never throws.
 */
export function makeWorkerCheck(
  sql: Sql | undefined,
  maxAgeMs = WORKER_HEARTBEAT_MAX_AGE_MINUTES_DEFAULT * 60_000,
  timeoutMs = 2000,
): () => Promise<WorkerStatus> {
  return async () => {
    if (!sql) return 'unknown';
    let timer: NodeJS.Timeout | undefined;
    try {
      const rows = await Promise.race([
        sql<{ age: number | null }[]>`
          select extract(epoch from now() - max(finished_at))::float8 as age
          from worker_heartbeats`,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('worker health check timed out')), timeoutMs);
        }),
      ]);
      const age = rows[0]?.age;
      if (age === null || age === undefined) return 'never_run';
      return age * 1000 <= maxAgeMs ? 'ok' : 'stale';
    } catch {
      return 'unknown';
    } finally {
      clearTimeout(timer);
    }
  };
}

/** Health probe: `SELECT 1` with a timeout. Never throws. */
export function makeDbCheck(sql: Sql | undefined, timeoutMs = 2000): () => Promise<DbStatus> {
  return async () => {
    if (!sql) return 'unconfigured';
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        sql`select 1`,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('db health check timed out')), timeoutMs);
        }),
      ]);
      return 'ok';
    } catch {
      return 'down';
    } finally {
      clearTimeout(timer);
    }
  };
}
