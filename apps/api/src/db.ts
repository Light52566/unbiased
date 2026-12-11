import postgres, { type ISql } from 'postgres';
import type { DbStatus } from './app.js';

export type Sql = ReturnType<typeof postgres>;

/** What runs a query: the pool or a transaction from `sql.begin`. */
export type Queryable = ISql;

/** One small pool per process. Returns undefined when DATABASE_URL is unset. */
export function connect(url = process.env.DATABASE_URL): Sql | undefined {
  if (!url) return undefined;
  return postgres(url, { max: 5, connect_timeout: 5, idle_timeout: 30 });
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
