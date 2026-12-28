// The 5,000 monthly users traffic profile for the k6 load test (load.js).
// Every assumption is written out in docs/runbooks/load-test.md; change both together.

export const ASSUMPTIONS = {
  monthlyUsers: 5000,
  /** Share of monthly users who open the app on a given day. */
  dailyActiveShare: 0.2,
  sessionsPerDailyUser: 2,
  /** Share of a day's sessions that fall in its busiest hour. */
  peakHourShare: 0.15,
  /** Busiest minute against the busiest hour's average. */
  burstFactor: 3,
};

/** Requests one reader session makes; load.js runs exactly these. */
export const REQUESTS_PER_SESSION = {
  feed: 2, // first page and the next one
  events: 1, // the event list
  event: 2, // two event (compare) pages
  story: 2, // two article pages
};

/** Peak session and request rates the assumptions give. */
export function peakRates(a = ASSUMPTIONS, perSession = REQUESTS_PER_SESSION) {
  const sessionsPerDay = a.monthlyUsers * a.dailyActiveShare * a.sessionsPerDailyUser;
  const sessionsPerMinute = ((sessionsPerDay * a.peakHourShare) / 60) * a.burstFactor;
  const requests = Object.values(perSession).reduce((sum, n) => sum + n, 0);
  return {
    sessionsPerDay,
    sessionsPerMinute,
    requestsPerSession: requests,
    requestsPerSecond: (sessionsPerMinute * requests) / 60,
  };
}

/**
 * LOAD_MULTIPLIER scales the peak (1 when unset), e.g. 3 to check headroom. Positive number
 * up to 20.
 */
export function multiplier(env) {
  const raw = (env.LOAD_MULTIPLIER ?? '').trim();
  if (!raw) return 1;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 20) {
    throw new Error(`LOAD_MULTIPLIER must be a number above 0 and at most 20, got ${raw}`);
  }
  return n;
}
