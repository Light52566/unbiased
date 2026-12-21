import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

/**
 * Drizzle for better-auth, on a pool of its own. Never pass it the API's shared client:
 * drizzle's postgres-js driver turns that client's date and timestamp parsers into
 * pass-throughs, so every other query then gets strings where it expects Dates and the
 * feed fails (`first_seen_at.toISOString is not a function`) as soon as sign-in is on.
 */
export function connectAuthDb(url: string) {
  return drizzle(postgres(url, { max: 2, connect_timeout: 5, idle_timeout: 30 }));
}
