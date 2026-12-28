// Target checks for the k6 load test (load.js). Plain JavaScript so k6 and vitest both run it.
// See docs/runbooks/load-test.md.

/** Value LOAD_ALLOW_PRODUCTION must have to aim the test at a production host. */
export const ALLOW_PRODUCTION_VALUE = 'yes';

const URL_PATTERN = /^(https?):\/\/(\[[^\]]+\]|[^/:?#]+)(:\d+)?(\/[^?#]*)?$/i;

/** True for addresses that never leave the machine or the private network. */
export function isLocalHost(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  if (h === 'host.docker.internal' || h === '::1') return true;
  const ip = h.split('.').map(Number);
  if (ip.length !== 4 || ip.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return (
    ip[0] === 127 ||
    ip[0] === 10 ||
    (ip[0] === 172 && ip[1] >= 16 && ip[1] <= 31) ||
    (ip[0] === 192 && ip[1] === 168)
  );
}

const hostList = (value) =>
  (value ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase().replace(/\.$/, ''))
    .filter(Boolean);

/**
 * Reads the target from the environment and refuses unsafe ones.
 *
 * - LOAD_BASE_URL (required, no default): API root, e.g. http://localhost:3000 or
 *   https://staging.example.org/api.
 * - LOAD_PRODUCTION_HOSTS: comma-separated production hostnames. Required for any target that
 *   is not local, so the guard always knows what to refuse.
 * - LOAD_ALLOW_PRODUCTION: must be exactly "yes" to aim at one of those hosts.
 *
 * Returns the base URL without a trailing slash; throws (which aborts k6) otherwise.
 */
export function resolveTarget(env) {
  const raw = (env.LOAD_BASE_URL ?? '').trim();
  if (!raw) throw new Error('LOAD_BASE_URL is not set. There is no default target.');
  const match = URL_PATTERN.exec(raw);
  if (!match) throw new Error(`LOAD_BASE_URL is not an http(s) URL: ${raw}`);
  const host = match[2].toLowerCase().replace(/\.$/, '');
  const baseUrl = raw.replace(/\/+$/, '');
  if (isLocalHost(host)) return baseUrl;

  const production = hostList(env.LOAD_PRODUCTION_HOSTS);
  if (production.length === 0) {
    throw new Error(
      `LOAD_PRODUCTION_HOSTS is not set. Name the production host(s) so a remote target ` +
        `(${host}) can be checked against them.`,
    );
  }
  if (production.includes(host) && env.LOAD_ALLOW_PRODUCTION !== ALLOW_PRODUCTION_VALUE) {
    throw new Error(
      `${host} is a production host. Run against a staging copy, or set ` +
        `LOAD_ALLOW_PRODUCTION=${ALLOW_PRODUCTION_VALUE} if you really mean production.`,
    );
  }
  return baseUrl;
}

/** Most snippets a single run may score: each one is a paid LLM call. */
export const MAX_SNIPPETS = 50;

/**
 * How many snippets to score: LOAD_SNIPPETS, 0 (off) when unset. Refuses more than
 * MAX_SNIPPETS and anything that is not a whole number.
 */
export function snippetCount(env) {
  const raw = (env.LOAD_SNIPPETS ?? '').trim();
  if (!raw) return 0;
  if (!/^\d+$/.test(raw)) throw new Error(`LOAD_SNIPPETS must be a whole number, got ${raw}`);
  const n = Number(raw);
  if (n > MAX_SNIPPETS) {
    throw new Error(`LOAD_SNIPPETS=${n} is above the cap of ${MAX_SNIPPETS} paid LLM calls`);
  }
  return n;
}
