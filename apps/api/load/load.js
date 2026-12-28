/* global __ENV */
// k6 load test: feed, story, event and (opt-in) snippet flows at the 5,000 monthly users
// profile. How to run it, and why these numbers: docs/runbooks/load-test.md.
//
//   LOAD_BASE_URL=http://localhost:3000 LOAD_PROFILE=smoke k6 run apps/api/load/load.js
import { check, group, sleep } from 'k6';
import http from 'k6/http';

import { resolveTarget, snippetCount } from './guard.js';
import { multiplier, peakRates } from './profile.js';

// Both throw, which stops k6 before a single request is sent.
const BASE = resolveTarget(__ENV);
const SNIPPETS = snippetCount(__ENV);
const PROFILE = (__ENV.LOAD_PROFILE ?? 'load').trim();
if (PROFILE !== 'load' && PROFILE !== 'smoke') {
  throw new Error(`LOAD_PROFILE must be "load" or "smoke", got ${PROFILE}`);
}

const peak = Math.ceil(peakRates().sessionsPerMinute * multiplier(__ENV));

const readers =
  PROFILE === 'smoke'
    ? { executor: 'shared-iterations', vus: 1, iterations: 3, maxDuration: '1m' }
    : {
        executor: 'ramping-arrival-rate',
        startRate: 0,
        timeUnit: '1m',
        preAllocatedVUs: 10,
        maxVUs: 50,
        stages: [
          { target: peak, duration: '2m' }, // warm up
          { target: peak, duration: '10m' }, // hold the peak minute
          { target: 0, duration: '1m' },
        ],
      };

const scenarios = { readers: { ...readers, exec: 'readerSession' } };
if (SNIPPETS > 0) {
  // One at a time, a fixed number of calls: the cost is capped by LOAD_SNIPPETS.
  scenarios.snippets = {
    executor: 'shared-iterations',
    vus: 1,
    iterations: SNIPPETS,
    maxDuration: '10m',
    exec: 'snippet',
  };
}

export const options = {
  scenarios,
  thresholds: {
    // Cached feed reads: the shared first pages every signed-out reader asks for.
    'http_req_duration{flow:feed,cached:yes}': ['p(95)<500'],
    'http_req_duration{flow:story}': ['p(95)<1000'],
    'http_req_duration{flow:event}': ['p(95)<1000'],
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
  },
};

// The first feed pages readers share, so the CDN and the API's ETag answer them.
const SHARED_FEEDS = ['', 'countries=US', 'countries=TR&languages=tr', 'countries=DE,FR'];

const pick = (list) => list[Math.floor(Math.random() * list.length)];
const sample = (list, n) => [...list].sort(() => Math.random() - 0.5).slice(0, n);

function getJson(path, tags) {
  const res = http.get(`${BASE}${path}`, { tags });
  check(res, { [`${tags.flow} 200`]: (r) => r.status === 200 });
  try {
    return res.status === 200 ? res.json() : null;
  } catch {
    return null;
  }
}

/** One signed-out reader: two feed pages, the event list, two events, two stories. */
export function readerSession() {
  const query = pick(SHARED_FEEDS);
  const sep = query ? '&' : '';
  let items = [];

  group('feed', () => {
    const first = getJson(`/feed?${query}${sep}limit=20`, { flow: 'feed', cached: 'yes' });
    items = first?.items ?? [];
    if (first?.nextCursor) {
      const next = `/feed?${query}${sep}limit=20&cursor=${encodeURIComponent(first.nextCursor)}`;
      const second = getJson(next, { flow: 'feed', cached: 'no' });
      items = items.concat(second?.items ?? []);
    }
  });
  sleep(1);

  group('event', () => {
    const events = getJson('/events?limit=20', { flow: 'events' })?.items ?? [];
    for (const event of sample(events, 2)) {
      getJson(`/events/${event.id}?limit=20`, { flow: 'event', name: '/events/{id}' });
    }
  });
  sleep(1);

  group('story', () => {
    for (const item of sample(items, 2)) {
      getJson(`/articles/${item.id}`, { flow: 'story', name: '/articles/{id}' });
    }
  });
}

// Short texts (one English, one Turkish) keep the words, and the bill, small.
const SNIPPET_TEXTS = [
  { text: 'The council approved the new budget after a long debate.', language: 'en' },
  { text: 'Meclis uzun bir tartışmanın ardından yeni bütçeyi onayladı.', language: 'tr' },
];

/** One paid LLM call through POST /score. Off unless LOAD_SNIPPETS is set. */
export function snippet() {
  const body = pick(SNIPPET_TEXTS);
  const headers = { 'Content-Type': 'application/json' };
  // Where sign-in is on, /score needs an account: pass a test account's session cookie.
  if (__ENV.LOAD_SESSION_COOKIE) headers.Cookie = __ENV.LOAD_SESSION_COOKIE;
  const res = http.post(`${BASE}/score`, JSON.stringify(body), {
    headers,
    tags: { flow: 'snippet' },
    // 429: the per-client limit (10 a minute) did its job; not a server failure.
    responseCallback: http.expectedStatuses(200, 429),
  });
  check(res, { 'snippet 200 or 429': (r) => r.status === 200 || r.status === 429 });
  sleep(6); // stay under the per-client limit
}
