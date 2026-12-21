// Format of the curated source lists in data/sources/<country>.yaml.
// The JSON Schema in data/sources/schema.json is generated from this file
// (`pnpm --filter @unbiased/db sources:schema`).
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AxisIdSchema,
  CountryCodeSchema,
  LanguageTagSchema,
  normaliseHomepage,
} from '@unbiased/shared';
import { parse, YAMLParseError } from 'yaml';
import { z } from 'zod';

/** data/sources/ at the repo root. */
export const sourcesDir = fileURLToPath(new URL('../../../data/sources/', import.meta.url));

/**
 * Where the seed reads the curated lists: SOURCES_DIR when set (the API image ships the
 * lists at /app/data/sources, see infra/prod/compose.yml), else data/sources/ in the repo.
 */
export function seedSourcesDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.SOURCES_DIR || sourcesDir;
}

export const SOURCE_KINDS = [
  'newspaper',
  'magazine',
  'broadcaster',
  'public_broadcaster',
  'state_media',
  'news_agency',
  'digital',
] as const;

const HttpUrlSchema = z.url({ protocol: /^https?$/ });

/** An existing third-party rating of an outlet, kept with where it came from. */
export const PriorRatingSchema = z.strictObject({
  /** Who published the rating, e.g. "Media Bias/Fact Check" or "AllSides". */
  rater: z.string().min(1),
  /** The rater's own label, verbatim, e.g. "Left-Center". */
  label: z.string().min(1),
  /** Our axis the rating speaks to, when it maps onto one. */
  axis: AxisIdSchema.optional(),
  /** Page where the rating was published. */
  url: HttpUrlSchema,
  /** Date the rating was read, YYYY-MM-DD. */
  retrieved: z.iso.date(),
});
export type PriorRating = z.infer<typeof PriorRatingSchema>;

export const SourceEntrySchema = z.strictObject({
  name: z.string().min(1),
  homepage: HttpUrlSchema,
  /** RSS or Atom feed; null when the outlet has none. */
  feed_url: HttpUrlSchema.nullable(),
  kind: z.enum(SOURCE_KINDS),
  /** ISO 3166-1 alpha-2, upper case. Must match the file name. */
  country: CountryCodeSchema,
  /** BCP 47 tag of the main publishing language of this edition. */
  language: LanguageTagSchema,
  /** Owner or owning group; null when unknown. */
  owner: z.string().min(1).nullable(),
  prior_ratings: z.array(PriorRatingSchema).default([]),
  /** Store only the feed's title and summary, never full text (publisher does not allow it). */
  summary_only: z.boolean().default(false),
  /**
   * On the free plan's outlet list when first seeded. After that the admin dashboard decides.
   */
  free_plan: z.boolean().default(false),
  /**
   * Set when feed_url is a plain sitemap (every page of the site, no titles): only URLs
   * containing this path, e.g. "/haber/", are fetched as articles.
   */
  article_path: z
    .string()
    .regex(/^\/\S+$/, 'must be a path like "/haber/"')
    .nullable()
    .default(null),
  /**
   * Homepages this outlet was listed under before (e.g. after a rebrand). The seed moves an
   * existing row for an old homepage to `homepage`, or merges it into the row already there.
   */
  previous_homepages: z.array(HttpUrlSchema).default([]),
});
export type SourceEntry = z.infer<typeof SourceEntrySchema>;

export const SourceListSchema = z.strictObject({
  sources: z.array(SourceEntrySchema).min(1),
});

/** JSON Schema for editors and other tools; checked in as data/sources/schema.json. */
export function sourceListJsonSchema(): Record<string, unknown> {
  return {
    ...z.toJSONSchema(SourceListSchema, { io: 'input' }),
    $id: 'https://github.com/Light52566/unbiased/data/sources/schema.json',
    title: 'Unbiased curated source list (data/sources/<country>.yaml)',
  };
}

export class SourceListError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`Invalid source lists:\n${problems.map((p) => `  ${p}`).join('\n')}`);
    this.name = 'SourceListError';
    this.problems = problems;
  }
}

function pathOf(path: PropertyKey[]): string {
  return path.map((p) => (typeof p === 'number' ? `[${p}]` : `.${String(p)}`)).join('') || '.';
}

/**
 * Validates one YAML file's text. Returns its sources, or a list of
 * `file: path: message` problems.
 */
export function parseSourceList(
  file: string,
  text: string,
): { sources: SourceEntry[]; problems: string[] } {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (err) {
    const msg = err instanceof YAMLParseError ? err.message : String(err);
    return { sources: [], problems: [`${file}: not valid YAML: ${msg}`] };
  }
  const result = SourceListSchema.safeParse(raw);
  if (!result.success) {
    return {
      sources: [],
      problems: result.error.issues.map((i) => `${file}: ${pathOf(i.path)}: ${i.message}`),
    };
  }
  const sources = result.data.sources;
  const problems: string[] = [];
  const expected = basename(file).replace(/\.ya?ml$/, '');
  if (!/^[a-z]{2}$/.test(expected)) {
    problems.push(`${file}: file name must be a lower-case ISO 3166-1 alpha-2 code, e.g. tr.yaml`);
  }
  sources.forEach((s, i) => {
    if (s.country !== expected.toUpperCase()) {
      problems.push(
        `${file}: .sources[${i}].country: "${s.country}" does not match file name (expected "${expected.toUpperCase()}")`,
      );
    }
  });
  return { sources: problems.length ? [] : sources, problems };
}

// Lives in @unbiased/shared so the API's add-source route spells homepages the same way.
export { normaliseHomepage };

/**
 * Loads and validates every data/sources/*.yaml file. Throws a SourceListError
 * listing every problem (including duplicate homepages, compared after
 * normaliseHomepage, and duplicate feed URLs, compared exactly as the
 * sources_feed_url_key index does, within and across files). A `previous_homepages` entry
 * must not match any current homepage or another entry's previous homepage.
 */
export function loadSourceLists(dir: string = sourcesDir): SourceEntry[] {
  const files = readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort();
  const all: SourceEntry[] = [];
  const problems: string[] = [];
  const seen = new Map<string, string>();
  const seenFeeds = new Map<string, string>();
  const previous: { where: string; homepage: string }[] = [];
  for (const f of files) {
    const result = parseSourceList(f, readFileSync(join(dir, f), 'utf8'));
    problems.push(...result.problems);
    result.sources.forEach((s, i) => {
      const where = `${f}: .sources[${i}]`;
      const key = normaliseHomepage(s.homepage);
      const prev = seen.get(key);
      if (prev) problems.push(`${where}.homepage: duplicate of ${prev} (${s.homepage})`);
      else seen.set(key, where);
      if (s.feed_url !== null) {
        const prevFeed = seenFeeds.get(s.feed_url);
        if (prevFeed) problems.push(`${where}.feed_url: duplicate of ${prevFeed} (${s.feed_url})`);
        else seenFeeds.set(s.feed_url, where);
      }
      s.previous_homepages.forEach((homepage, j) =>
        previous.push({ where: `${where}.previous_homepages[${j}]`, homepage }),
      );
      all.push(s);
    });
  }
  // Second pass, so a previous homepage is checked against every current one in every file.
  const seenPrevious = new Map<string, string>();
  for (const { where, homepage } of previous) {
    const key = normaliseHomepage(homepage);
    const current = seen.get(key);
    const earlier = seenPrevious.get(key);
    if (current) problems.push(`${where}: is the current homepage of ${current} (${homepage})`);
    else if (earlier) problems.push(`${where}: duplicate of ${earlier} (${homepage})`);
    else seenPrevious.set(key, where);
  }
  if (problems.length) throw new SourceListError(problems);
  return all;
}
