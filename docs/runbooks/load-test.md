# Load test (5,000 monthly users)

Checks that the open beta setup holds the traffic we expect before we invite readers (roadmap
M6). The script is `apps/api/load/load.js` ([k6](https://grafana.com/docs/k6/latest/), v1 or
newer). It is not run in CI. The first full run (#910) went against the live beta; see
[Results](#results).

## Safety first

- **There is no default target.** `LOAD_BASE_URL` must be set, or k6 stops before any request.
- **Production is refused.** Any target that is not local (localhost, `127.*`, `10.*`,
  `172.16-31.*`, `192.168.*`, `*.local`) needs `LOAD_PRODUCTION_HOSTS`, the production
  hostname(s), comma-separated. A target on that list is refused unless
  `LOAD_ALLOW_PRODUCTION=yes`. Set that only with the owner's go-ahead for that run, and watch
  it: the script does not stop by itself when the site slows down or fails.
- **Snippet scoring is off.** `POST /score` calls a paid LLM, so the snippet flow only runs when
  `LOAD_SNIPPETS` is set, and at most 50 calls per run (see below).

The checks live in `apps/api/load/guard.js` and are tested in `guard.test.js` (part of
`pnpm turbo run test`).

## Running it

Install k6 (`brew install k6`, or the binary from its releases page). Paths are relative to the
repo root.

**Smoke, against the local docker compose stack** (1 reader, 3 sessions, about 10 s):

```sh
docker compose -f infra/docker-compose.yml --profile app up -d
LOAD_BASE_URL=http://localhost:3000 LOAD_PROFILE=smoke k6 run apps/api/load/load.js
```

An empty database still passes: feed and event lists come back empty and the story and event
pages are skipped. Run the worker's fetch job first for a realistic run.

**Full profile, against a staging copy** (13 minutes):

```sh
LOAD_BASE_URL=https://staging.example.org/api \
LOAD_PRODUCTION_HOSTS=beta.example.com \
k6 run apps/api/load/load.js
```

Behind Caddy the API is under `/api`; talking to the API container directly it isn't.

| Variable | Default | Meaning |
|---|---|---|
| `LOAD_BASE_URL` | none (required) | API root |
| `LOAD_PRODUCTION_HOSTS` | none | Production hostnames; required for non-local targets |
| `LOAD_ALLOW_PRODUCTION` | unset | `yes` lets the test hit a production host |
| `LOAD_PROFILE` | `load` | `load` (the profile below) or `smoke` |
| `LOAD_MULTIPLIER` | `1` | Scales the peak rate (0 to 20), e.g. `3` for headroom |
| `LOAD_SNIPPETS` | `0` (off) | Number of `POST /score` calls, at most 50 |
| `LOAD_SESSION_COOKIE` | unset | `Cookie` header of a test account, for `/score` where sign-in is on |

### Turning on snippet scoring

Each call scores a short text (one English, one Turkish) with the LLM, a few cents at most.
Keep the count small:

```sh
LOAD_BASE_URL=... LOAD_PRODUCTION_HOSTS=... LOAD_SNIPPETS=5 \
LOAD_SESSION_COOKIE='better-auth.session_token=...' k6 run apps/api/load/load.js
```

The calls run one at a time, 6 s apart, beside the reader traffic. Where sign-in is on, use a
test account: the words count against its monthly plan. A 429 (the 10 per minute per-client
limit) counts as expected, not as a failure.

## The profile

| Assumption | Value |
|---|---|
| Monthly users | 5,000 |
| Daily active share | 20% → 1,000 a day |
| Sessions per daily user | 2 → 2,000 sessions a day |
| Busiest hour | 15% of the day → 300 sessions |
| Busiest minute | 3× the busiest hour's average → **15 sessions a minute** |
| Requests per session | 7: 2 feed pages, the event list, 2 events, 2 stories |
| **Peak request rate** | **105 a minute, about 1.75 a second** (×`LOAD_MULTIPLIER`) |

Every session is a signed-out reader. Its first feed page is one of four shared queries (all,
US, Türkiye in Turkish, Germany and France), the pages the CDN caches; the second page uses a
cursor. Sessions start at the given rate whatever the response times (arrival rate), ramp up
over 2 minutes, hold the peak 10 minutes and ramp down 1 minute. The numbers live in
`apps/api/load/profile.js`; change them and this table together (the test checks the rates).

## Thresholds

The run fails (k6 exits non-zero) when any of these is missed:

| Metric | Limit |
|---|---|
| p95 of cached feed reads (`flow:feed, cached:yes`) | under 500 ms |
| p95 of story pages and event pages | under 1,000 ms |
| Failed requests (`http_req_failed`) | under 1% |
| Checks (status 200) | over 99% |

## Recording server CPU and memory

k6 only sees response times. To see how much room the server has left, record its load during
the run. On the server, start this just before the test; it takes a sample about every 15 seconds
for 15 minutes and prints as it goes:

```sh
for i in $(seq 60); do
  date -u '+time %T'
  docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}'
  free -m | awk '/^Mem:/ {print "host " $3 " MB of " $2 " MB"}'
  sleep 13
done | tee ~/load-stats.txt
```

Then print the peaks for the results table:

```sh
awk '/^time/ {cpu = 0} $2 ~ /%$/ {cpu += $2; if (cpu > peak) peak = cpu}
  /^host/ {if ($2 > mem) mem = $2; total = $5}
  END {printf "CPU peak %.0f%%, memory peak %d of %d MB\n", peak, mem, total}' ~/load-stats.txt
```

100% CPU is one core, so a 6 vCPU server tops out at 600%. The CPU peak adds up the containers;
memory is the whole server.

## Results

Fill in one row per run. Note the commit, the host size, whether the CDN was in front, and the
CPU and memory peaks from the step above.

| Date | Target | Commit | Profile × multiplier | Feed p95 (cached) | Story p95 | Event p95 | Error rate | Pass | Notes |
|---|---|---|---|---|---|---|---|---|---|
| 2026-12-31 | Live beta, 6 vCPU / 12 GB, through Cloudflare | `0f61e26` | load × 1 | 389 ms | 318 ms | 315 ms | 0% of 1,204 | Yes | See below |

**2026-12-31.** Run from the US, so the times include the trip to the beta. Response times stayed
flat for the whole run. Cloudflare was in front but did not cache the feed
(`cf-cache-status: DYNAMIC`, #970), so the server answered every read itself. Server CPU and
memory were not recorded.
