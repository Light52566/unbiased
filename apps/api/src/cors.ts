/**
 * Origins allowed to call the API from a browser, from a comma-separated list such as
 * `http://localhost:8081,http://127.0.0.1:8081`. Empty or unset means none: in production
 * the web app calls the API on its own origin, so no CORS headers are needed.
 */
export function parseCorsOrigins(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter((origin) => origin.length > 0);
}
