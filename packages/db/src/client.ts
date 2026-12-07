import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

import * as schema from './schema.ts';

export type Database = ReturnType<typeof createDb>['db'];

/** Reads DATABASE_URL, failing loudly when it is missing. */
export function databaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL is not set (see .env.example)');
  }
  return url;
}

/** Opens a connection pool. Call `close()` when done (scripts, tests). */
export function createDb(url: string = databaseUrl(), options: postgres.Options<never> = {}) {
  const client = postgres(url, { onnotice: () => {}, ...options });
  const db = drizzle(client, { schema });
  return { db, close: () => client.end() };
}
