# CDN cache (Cloudflare)

Every signed-out reader gets the same pre-scored corpus, so Cloudflare can answer most reads
from its edge and the one server only does the work once a minute per URL (#317).

## What the API sends

| Response | `Cache-Control` | Notes |
|---|---|---|
| `GET /feed`, `/events`, `/events/{id}`, `/articles/{id}`, signed out, 200 or 301 | `public, max-age=0, s-maxage=60, stale-while-revalidate=300` | Also `ETag`; a matching `If-None-Match` gets a 304 |
| The same reads, signed in | `private, no-cache` | The reader's plan decides which outlets they see |
| `GET /axes`, 200 | `public, max-age=300, stale-while-revalidate=86400` | Set by the route |
| Everything else: `/me/*`, `/lists`, `/auth/*`, writes, errors, `/health` | `private, no-store` | Set when a route sets nothing |

`max-age=0` makes browsers and the app ask again on every read (cheap with the `ETag`), so
pull-to-refresh is never more than a minute behind. `s-maxage=60` is the edge's time.
The values are in `apps/api/src/cache.ts`. Every response says `Vary: Cookie, Authorization`,
but Cloudflare ignores `Vary` for JSON, so the rule below has to keep signed-in readers out.

## Cache rule

Cloudflare doesn't cache JSON by default. Add one rule: dashboard › the zone › Caching ›
Cache Rules › Create rule.

- **Name:** `API public reads`
- **When incoming requests match** (Edit expression, replace the host):

  ```
  http.host eq "beta.example.com"
  and http.request.method eq "GET"
  and (http.request.uri.path eq "/api/feed"
       or http.request.uri.path eq "/api/events"
       or starts_with(http.request.uri.path, "/api/events/")
       or starts_with(http.request.uri.path, "/api/articles/"))
  and not http.cookie contains "session_token"
  and not any(lower(http.request.headers.names[*])[*] eq "authorization")
  ```

- **Then:** Eligible for cache.
  - Edge TTL: *Use cache-control header if present, bypass cache if not*.
  - Browser TTL: *Respect origin TTL*.
  - Cache key: leave the default (whole query string). Filters, cursors and `limit` are in the
    query, so each combination is its own entry.
  - Serve stale content while revalidating: on.

Leave `/api/axes` to Cloudflare's default (it isn't cached as JSON either); add its path to
the rule if it ever shows up in the origin's traffic.

**Signed-in readers bypass the rule** through the cookie (`better-auth.session_token`, or
`__Secure-better-auth.session_token` on HTTPS) and the `Authorization` header. If the auth
cookie name ever changes, update the rule the same day, or paid readers get the free feed.

## Checking it

```sh
curl -sI https://beta.example.com/api/feed | grep -iE 'cf-cache-status|cache-control|etag'
```

Run it twice. The second time should say `cf-cache-status: HIT` (or `REVALIDATED`). With a
session cookie it should say `DYNAMIC` or `BYPASS`:

```sh
curl -sI -H 'cookie: better-auth.session_token=x' https://beta.example.com/api/feed | grep -i cf-cache-status
```

The hit ratio is under the zone › Caching › Overview (*Percent cached*); filter on path
`/api/feed`. It should rise above 80% within a day of normal traffic.

## Purging

New stories show up within `s-maxage` (a minute), so there's normally nothing to purge. After
removing an article or outlet that must disappear at once: Caching › Configuration › Purge
Cache › Custom purge › prefix `beta.example.com/api/`.

## Active-user count

Edge hits never reach the API, so the `x-unbiased-client` header on `GET /feed` only counts
readers whose request missed the cache. The app also sends `POST /api/ping` with the same
header once per UTC day (on launch and on return to the foreground, #875). Keep `/api/ping`
out of the cache rule: it is a POST, so the rule above never matches it, and the API answers it
`private, no-store`.
