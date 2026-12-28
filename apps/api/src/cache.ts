import type { MiddlewareHandler } from 'hono';
import { etag } from 'hono/etag';

/**
 * Cache-Control for an anonymous read of the shared corpus (GET /feed, /events, /events/{id},
 * /articles/{id}). Every signed-out reader gets the same answer, so a shared cache (Cloudflare)
 * may keep it for a minute and serve it stale for 5 more while it refetches. Browsers and the
 * app keep a copy but check it each time (max-age=0); with the ETag that costs a 304.
 */
export const PUBLIC_CACHE_CONTROL = 'public, max-age=0, s-maxage=60, stale-while-revalidate=300';

/**
 * Cache-Control for the same reads by a signed-in reader. Their plan decides which outlets
 * they see, so no shared cache may keep it; their own client may, checking it each time.
 */
export const PERSONAL_CACHE_CONTROL = 'private, no-cache';

/** Cache-Control for every response that sets none: per-user, errors and writes. */
export const DEFAULT_CACHE_CONTROL = 'private, no-store';

/** Statuses a shared cache may keep: the answer and a merged event's permanent redirect. */
const CACHEABLE = new Set([200, 301, 304]);

/**
 * Outermost middleware: answers that set no Cache-Control of their own are never stored, so a
 * CDN rule can never cache a per-user or error response by mistake.
 */
export const defaultCacheControl: MiddlewareHandler = async (c, next) => {
  await next();
  if (!c.res.headers.has('Cache-Control'))
    c.res.headers.set('Cache-Control', DEFAULT_CACHE_CONTROL);
};

/**
 * For the public reads: an ETag (and a 304 for a matching If-None-Match) on every 200, and
 * Cache-Control that is public for signed-out readers and private for signed-in ones.
 * Needs `user` from sessionMiddleware, so register it after that.
 *
 * A request with a cookie or Authorization header is treated as personal even when `user` is
 * null: sessionMiddleware sets null when the lookup fails, and a signed-in reader's answer
 * must never land in a shared cache.
 */
export function publicCache(): MiddlewareHandler {
  const withEtag = etag();
  return async (c, next) => {
    // Outside the ETag middleware: its 304 keeps only the ETag header.
    await withEtag(c, next);
    if (!CACHEABLE.has(c.res.status)) return;
    const headers = c.req.raw.headers;
    const personal = c.get('user') || headers.has('cookie') || headers.has('authorization');
    c.res.headers.set('Cache-Control', personal ? PERSONAL_CACHE_CONTROL : PUBLIC_CACHE_CONTROL);
    // Shared caches that honour Vary must not hand an anonymous copy to a signed-in reader.
    c.res.headers.append('Vary', 'Cookie, Authorization');
  };
}
