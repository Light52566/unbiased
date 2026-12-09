// Fetches every feed_url in data/sources/*.yaml and reports which ones work.
// Agent sandboxes can't reach news sites, so this runs from a GitHub runner
// (.github/workflows/check-feeds.yml) and writes a Markdown table.
//   node src/check-feeds.ts            print the table
//   GITHUB_STEP_SUMMARY=... node ...   also append it to the job summary
import { appendFileSync } from 'node:fs';

import { isMain } from './is-main.ts';
import { loadSourceLists, sourcesDir, type SourceEntry } from './source-list.ts';

export type FeedStatus = 'ok' | 'redirected' | 'empty' | 'not_a_feed' | 'failed';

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

/**
 * True when the body starts like an RSS, RDF or Atom document, or like a (news)
 * sitemap or sitemap index, which the worker also ingests (#131).
 */
export function looksLikeFeed(body: string): boolean {
  const head = body
    .replace(/^\uFEFF/, '')
    .slice(0, 2048)
    .toLowerCase();
  return /<(rss|feed|rdf:rdf|urlset|sitemapindex)[\s>]/.test(head);
}

/**
 * True when the body holds at least one RSS/RDF `<item>`, Atom `<entry>`, sitemap
 * `<url>` or sitemap-index `<sitemap>`. Only the first MAX_BODY_BYTES are read, so
 * a feed whose header alone is larger than that would count as empty.
 */
export function hasItems(body: string): boolean {
  if (/<(item|entry)[\s>]/i.test(body)) return true;
  // Sitemap entries must hold a <loc>: RSS uses a bare <url> inside <image> for the logo.
  return /<(url|sitemap)[\s>](?:(?!<\/\1>)[\s\S])*?<loc[\s>]/i.test(body);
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
  // A valid but empty feed gives the worker nothing, so it does not count as working.
  if (!hasItems(response.body)) return { status: 'empty', detail, finalUrl };
  return { status: finalUrl ? 'redirected' : 'ok', detail, finalUrl };
}

/**
 * Bytes of each response we read. looksLikeFeed only needs the first 2 KB, but hasItems
 * must reach the first item: RDF feeds such as DW's list every item in <items><rdf:Seq>
 * before the first <item>, which can take more than 16 KB.
 */
export const MAX_BODY_BYTES = 256 * 1024;

/**
 * Decodes at most `maxBytes` of the body as UTF-8, then cancels the stream so a
 * huge or endless response does not sit in memory until the timeout.
 */
export async function readHead(res: Response, maxBytes = MAX_BODY_BYTES): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let read = 0;
  try {
    while (read < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, maxBytes - read);
      read += chunk.byteLength;
      text += decoder.decode(chunk, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/**
 * Runs `fn` over `items` with at most `limit` calls in flight. Each worker takes
 * the next item as soon as it finishes, so one slow call never stalls the rest.
 * Results keep the order of `items`.
 */
export async function mapPool<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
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
    const body = await readHead(res);
    return { ...base, ...classify(source.feed_url, { status: res.status, url: res.url, body }) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ...base, status: 'failed', detail: message, finalUrl: null };
  }
}

export function renderTable(checks: FeedCheck[]): string {
  const order: FeedStatus[] = ['failed', 'not_a_feed', 'empty', 'redirected', 'ok'];
  const sorted = [...checks].sort(
    (a, b) =>
      order.indexOf(a.status) - order.indexOf(b.status) || a.country.localeCompare(b.country),
  );
  const counts = order
    .map((s) => `${s}: ${checks.filter((c) => c.status === s).length}`)
    .join(', ');
  // Keep each value on one row and stop it opening code spans or HTML tags.
  const cell = (s: string) =>
    s
      .replace(/\r\n|[\r\n]/g, ' ')
      .replace(/[|`]/g, '\\$&')
      .replace(/</g, '&lt;');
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
  // A few at a time: polite to publishers and still quick.
  const checks = await mapPool(sources, 6, (s) => checkFeed(s));
  const table = renderTable(checks);
  process.stdout.write(table);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, table);
}

if (isMain(import.meta.url)) await main();
