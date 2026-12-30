# Uptime checks

How we learn the app is down (#319). Sentry does the monitoring; no other service is used
(decided 2026-12-30, #960). There is no public status page.

## What Sentry watches

The plan includes one uptime monitor and one cron monitor; both are in use. Keep it to these
two and one environment (`SENTRY_ENVIRONMENT`, empty = production).

| Check | What it does | Alert when |
|---|---|---|
| Uptime monitor (set up in Sentry's UI) | Polls the public web page every minute | The page doesn't answer 2xx |
| Cron monitor `unbiased-jobs` (created by the worker's code) | After each successful `fetch_feeds` run (every 5 min) the job runner asks `API_INTERNAL_URL/health/ready`: 200 = `ok` check-in, anything else or no answer = `error` | 3 missed or `error` check-ins in a row (15 min), so a deploy doesn't alert |

- The cron monitor's schedule and thresholds live in `MONITOR_CONFIG`
  (`services/worker/src/worker/monitoring.py`); each check-in creates or updates the
  monitor, so edit it there, not in Sentry's UI.
- It runs only when `SENTRY_DSN` is set on the `jobs` service. Without
  `API_INTERNAL_URL` it covers the worker only (always `ok`). A failing API call or
  check-in is logged as a warning and never fails the job.
- No check-in at all means the job runner stopped, Redis (arq's queue) is down, or the
  fetch run threw (often the database went away mid-run).

**Who gets the email:** Sentry emails the members of the Sentry project, as set in each
member's Sentry notification settings (today: Ata). A recovery (first `ok` again) closes the
issue and sends no page.

## What to do for each alert

- **Uptime monitor (web page down):** is Caddy up and the `web` container running
  (`docker compose ps`)? Check `docker compose logs caddy web`, then the API checks below.
- **Cron monitor, missed:** is the `jobs` container up (`docker compose ps jobs`) and is
  Redis? Read `docker compose logs jobs` for the last `fetch_feeds` run and its error.
- **Cron monitor, error:** the worker runs, but the API's `/health/ready` didn't answer
  200. Is the `api` container up? If it is, the database is down or slow: see
  `/health/ready` 503 below. The jobs log has an `API readiness check` warning with the
  status or connection error.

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

Out of scope for now: Sentry's uptime check gives no public status page, so leave
`EXPO_PUBLIC_STATUS_URL` unset.

Set `EXPO_PUBLIC_STATUS_URL` (http or https) at build time and Settings shows a "Service
status" link (en, tr) that opens it in the browser. Unset, the link is hidden.

## When a check fails

- `/health/ready` 503: is Postgres running (`docker compose ps db`)? See
  [database-restore.md](database-restore.md) if the data is gone.
- `/health/worker` 503 `stale`: is the worker container up, and is Redis (arq's queue)?
  Check the worker logs for the last `fetch_feeds` run.
- `/health/worker` 503 `unknown`: the database is down too; start with `/health/ready`.
