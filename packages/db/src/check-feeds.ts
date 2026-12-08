// Fetches every feed_url in data/sources/*.yaml and reports which ones work.
// Agent sandboxes can't reach news sites, so this runs from a GitHub runner
// (.github/workflows/check-feeds.yml) and writes a Markdown table.
//   node src/check-feeds.ts            print the table
//   GITHUB_STEP_SUMMARY=... node ...   also append it to the job summary
import { appendFileSync } from 'node:fs';

import { isMain } from './is-main.ts';
import { loadSourceLists, sourcesDir, type SourceEntry } from './source-list.ts';

export type FeedStatus = 'ok' | 'redirected' | 'not_a_feed' | 'failed';

export interface FeedCheck {
  name: string;
  country: string;
  feedUrl: string;
  status: FeedStatus;
  /** HTTP status, or the error message when the request failed. */
  detail: string;
  /** Where the request ended up after redirects, when that differs from feedUrl. */
  finalUrl: string | null;
}

/** True when the body starts like an RSS, RDF or Atom document. */
export function looksLikeFeed(body: string): boolean {
  const head = body
    .replace(/^\uFEFF/, '')
    .slice(0, 2048)
    .toLowerCase();
  return /<(rss|feed|rdf:rdf)[\s>]/.test(head);
}

export function classify(
  feedUrl: string,
  response: { status: number; url: string; body: string },
): Pick<FeedCheck, 'status' | 'detail' | 'finalUrl'> {
  const finalUrl = response.url && response.url !== feedUrl ? response.url : null;
  const detail = `HTTP ${response.status}`;
  if (response.status < 200 || response.status >= 300)
    return { status: 'failed', detail, finalUrl };
  if (!looksLikeFeed(response.body)) return { status: 'not_a_feed', detail, finalUrl };
  return { status: finalUrl ? 'redirected' : 'ok', detail, finalUrl };
}

export async function checkFeed(
  source: SourceEntry & { feed_url: string },
  fetcher: typeof fetch = fetch,
  timeoutMs = 20_000,
): Promise<FeedCheck> {
  const base = { name: source.name, country: source.country, feedUrl: source.feed_url };
  try {
    const res = await fetcher(source.feed_url, {
      redirect: 'follow',
      headers: {
        'user-agent': 'UnbiasedFeedCheck/1.0',
        accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await res.text();
    return { ...base, ...classify(source.feed_url, { status: res.status, url: res.url, body }) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ...base, status: 'failed', detail: message, finalUrl: null };
  }
}

export function renderTable(checks: FeedCheck[]): string {
  const order: FeedStatus[] = ['failed', 'not_a_feed', 'redirected', 'ok'];
  const sorted = [...checks].sort(
    (a, b) =>
      order.indexOf(a.status) - order.indexOf(b.status) || a.country.localeCompare(b.country),
  );
  const counts = order
    .map((s) => `${s}: ${checks.filter((c) => c.status === s).length}`)
    .join(', ');
  const cell = (s: string) => s.replace(/\|/g, '\\|');
  const rows = sorted.map(
    (c) =>
      `| ${c.status} | ${c.country} | ${cell(c.name)} | ${cell(c.feedUrl)} | ${cell(c.detail)} | ${cell(c.finalUrl ?? '')} |`,
  );
  return [
    `### Feed check (${counts})`,
    '',
    '| Status | Country | Source | Feed URL | Detail | Final URL |',
    '|---|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}

async function main(): Promise<void> {
  const sources = loadSourceLists(sourcesDir).filter(
    (s): s is SourceEntry & { feed_url: string } => s.feed_url !== null,
  );
  const checks: FeedCheck[] = [];
  // A few at a time: polite to publishers and still quick.
  for (let i = 0; i < sources.length; i += 6) {
    checks.push(...(await Promise.all(sources.slice(i, i + 6).map((s) => checkFeed(s)))));
  }
  const table = renderTable(checks);
  process.stdout.write(table);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, table);
}

if (isMain(import.meta.url)) await main();
