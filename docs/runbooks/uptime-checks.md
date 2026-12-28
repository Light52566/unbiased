# Uptime checks

What an outside monitor should poll to know the app is down (#319). Choosing and setting up
the monitoring service and the status page is #917.

## Endpoints

Paths are the API's own; behind infra/prod they are under `/api` (e.g. `/api/health/ready`).

| Path | 200 when | 503 when | Body |
|---|---|---|---|
| `GET /health` | The process is up (always) | Never | `status`, `version`, `db` |
| `GET /health/ready` | The database answers `SELECT 1` within 2 s | It doesn't, or `DATABASE_URL` is unset | `{"status": "ok"}` or `{"status": "unavailable"}` |
| `GET /health/worker` | A scheduled worker job finished within `WORKER_HEARTBEAT_MAX_AGE_MINUTES` | It didn't, there was never a run, or the database can't be read | `{"status": "ok" \| "stale" \| "never_run" \| "unknown"}` |

- `/health` stays 200 on purpose: the deploy health check relies on it. Don't point an
  uptime monitor at it.
- `/health/ready` and `/health/worker` send `Cache-Control: no-store`, so neither the CDN
  nor a browser keeps a copy. Keep them out of any Cloudflare cache rule
  ([cdn-cache.md](cdn-cache.md)).
- Neither shows hostnames, error text or timings; read the API and worker logs for why.

## How the worker check works

Each time the worker's `fetch_feeds` job (every 5 minutes, and once at startup) finishes
without an error, it upserts its row in `worker_heartbeats` with the database's `now()`.
`/health/worker` compares the newest row with the database's `now()`, so clock drift between
the API and worker containers doesn't matter.

- `WORKER_HEARTBEAT_MAX_AGE_MINUTES` (API, default 30) is the allowed age: six fetch runs,
  so one slow or failed run doesn't page anyone.
- **Fresh install:** the table is empty, so the answer is 503 `never_run` until the worker
  finishes its first run (a few minutes after it starts). Turn the monitor on after the
  first deploy, or expect one alert.
- A run that throws (e.g. the database went away mid-run) writes no heartbeat. Feeds that
  fail to fetch don't count as errors: the job still finished.

## Status link in the app

Set `EXPO_PUBLIC_STATUS_URL` (http or https) at build time and Settings shows a "Service
status" link (en, tr) that opens it in the browser. Unset, the link is hidden.

## When a check fails

- `/health/ready` 503: is Postgres running (`docker compose ps db`)? See
  [database-restore.md](database-restore.md) if the data is gone.
- `/health/worker` 503 `stale`: is the worker container up, and is Redis (arq's queue)?
  Check the worker logs for the last `fetch_feeds` run.
- `/health/worker` 503 `unknown`: the database is down too; start with `/health/ready`.
