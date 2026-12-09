import { sql } from 'drizzle-orm';
import type { AxisId } from '@unbiased/shared';

import { createDb, type Database } from './client.ts';
import { isMain } from './is-main.ts';
import { biasAxes, sources } from './schema.ts';
import { loadSourceLists, normaliseHomepage, sourcesDir, type SourceEntry } from './source-list.ts';

type AxisRow = typeof biasAxes.$inferInsert;
type SourceRow = typeof sources.$inferInsert;

/** The launch bias axes, with English and Turkish labels. Keyed by id so every AxisId is covered. */
const AXES: Record<AxisId, Omit<AxisRow, 'id'>> = {
  economic: {
    name: { en: 'Economic', tr: 'Ekonomik' },
    description: {
      en: 'Attitude to markets, redistribution and the role of the state in the economy.',
      tr: 'Piyasalara, yeniden dağıtıma ve devletin ekonomideki rolüne bakış.',
    },
    negativePole: { en: 'Left', tr: 'Sol' },
    positivePole: { en: 'Right', tr: 'Sağ' },
  },
  social: {
    name: { en: 'Social', tr: 'Toplumsal' },
    description: {
      en: 'Attitude to personal freedom versus authority and order.',
      tr: 'Bireysel özgürlüğe karşı otorite ve düzene bakış.',
    },
    negativePole: { en: 'Libertarian', tr: 'Özgürlükçü' },
    positivePole: { en: 'Authoritarian', tr: 'Otoriter' },
  },
  government_alignment: {
    name: { en: 'Government alignment', tr: 'Hükümete yakınlık' },
    description: {
      en: 'How closely coverage follows the line of the government in power.',
      tr: 'Haberin iktidardaki hükümetin çizgisini ne kadar izlediği.',
    },
    negativePole: { en: 'Opposition', tr: 'Muhalif' },
    positivePole: { en: 'Government-aligned', tr: 'Hükümet yanlısı' },
  },
};

export const axisSeed: AxisRow[] = Object.entries(AXES).map(([id, axis]) => ({
  id: id as AxisId,
  ...axis,
}));

/** Maps one entry of data/sources/<country>.yaml to a sources row. */
export function sourceRow(entry: SourceEntry): SourceRow {
  return {
    name: entry.name,
    url: normaliseHomepage(entry.homepage),
    country: entry.country,
    language: entry.language,
    ownership: entry.owner,
    feedUrl: entry.feed_url,
    kind: entry.kind,
    priorRatings: entry.prior_ratings,
    summaryOnly: entry.summary_only,
    isCurated: true,
  };
}

export interface SeedOptions {
  /** Folder with the curated <country>.yaml lists. Defaults to data/sources/. */
  sourcesDir?: string;
}

export interface SeedResult {
  /** Curated sources inserted or updated. */
  sources: number;
  /** Other sources rows whose feed_url was cleared because a curated entry now claims it. */
  releasedFeeds: { url: string; feedUrl: string }[];
}

/**
 * Inserts or updates the bias axes and the curated sources (matched on homepage URL).
 * Safe to run repeatedly. Throws before touching the database if a source list is invalid.
 *
 * Feed URLs are unique (sources_feed_url_key). When a curated entry's feed URL is held by
 * another row (a user-added source, or a curated row whose YAML entry moved or was removed),
 * the curated entry wins: the other row's feed_url is set to NULL and the row is kept, so its
 * articles and scores survive. This is the same rule migration 0006 applied. Released feeds
 * are returned and printed. Everything runs in one transaction.
 */
export async function seed(url?: string, options: SeedOptions = {}): Promise<SeedResult> {
  const rows = loadSourceLists(options.sourcesDir ?? sourcesDir).map(sourceRow);
  const { db, close } = createDb(url, { max: 1 });
  try {
    return await db.transaction(async (tx) => {
      const releasedFeeds = await releaseClaimedFeeds(tx, rows);
      await upsert(tx, rows);
      return { sources: rows.length, releasedFeeds };
    });
  } finally {
    await close();
  }
}

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

/** Clears feed_url on rows that hold a curated feed under a different homepage. */
async function releaseClaimedFeeds(
  tx: Tx,
  rows: SourceRow[],
): Promise<SeedResult['releasedFeeds']> {
  const claims = rows.filter((r) => r.feedUrl != null).map((r) => [r.feedUrl!, r.url] as const);
  if (!claims.length) return [];
  const pairs = sql.join(
    claims.map(([feed, home]) => sql`(${feed}, ${home})`),
    sql`, `,
  );
  const released = await tx.execute<{ url: string; feed_url: string }>(sql`
    WITH claims(feed_url, url) AS (VALUES ${pairs})
    UPDATE ${sources} AS s SET feed_url = NULL
    FROM claims c
    WHERE s.feed_url = c.feed_url AND s.url <> c.url
    RETURNING s.url, c.feed_url`);
  return released.map((r) => ({ url: r.url, feedUrl: r.feed_url }));
}

async function upsert(tx: Tx, rows: SourceRow[]): Promise<void> {
  await tx
    .insert(biasAxes)
    .values(axisSeed)
    .onConflictDoUpdate({
      target: biasAxes.id,
      set: {
        name: sql`excluded.name`,
        description: sql`excluded.description`,
        negativePole: sql`excluded.negative_pole`,
        positivePole: sql`excluded.positive_pole`,
      },
    });
  if (!rows.length) return;
  await tx
    .insert(sources)
    .values(rows)
    .onConflictDoUpdate({
      target: sources.url,
      set: {
        name: sql`excluded.name`,
        country: sql`excluded.country`,
        language: sql`excluded.language`,
        ownership: sql`excluded.ownership`,
        feedUrl: sql`excluded.feed_url`,
        kind: sql`excluded.kind`,
        priorRatings: sql`excluded.prior_ratings`,
        summaryOnly: sql`excluded.summary_only`,
        isCurated: sql`excluded.is_curated`,
      },
    });
}

if (isMain(import.meta.url)) {
  const result = await seed();
  for (const r of result.releasedFeeds) {
    process.stdout.write(
      `cleared feed_url ${r.feedUrl} on ${r.url} (now held by a curated source)\n`,
    );
  }
  process.stdout.write(`seeded ${axisSeed.length} bias axes and ${result.sources} sources\n`);
}
