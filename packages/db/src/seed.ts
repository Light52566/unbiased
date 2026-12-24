import { eq, sql } from 'drizzle-orm';
import { CATEGORIES, type AxisId } from '@unbiased/shared';

import { createDb, type Database } from './client.ts';
import { isMain } from './is-main.ts';
import { articles, biasAxes, rawItems, sources, topics } from './schema.ts';
import {
  loadSourceLists,
  normaliseHomepage,
  seedSourcesDir,
  type SourceEntry,
} from './source-list.ts';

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
    articlePath: entry.article_path,
    inFreePlan: entry.free_plan,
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
  /**
   * Rows found under a curated entry's `previous_homepages`. `moved`: the row now has the new
   * homepage (same id). `merged`: a row already had the new homepage, so the old row's articles
   * and raw items were moved onto it and the old row was deleted.
   */
  renamed: { from: string; to: string; action: 'moved' | 'merged' }[];
}

/** (old homepage, new homepage) pairs from `previous_homepages`, both normalised. */
export function renames(entries: SourceEntry[]): { from: string; to: string }[] {
  return entries.flatMap((e) =>
    e.previous_homepages.map((prev) => ({
      from: normaliseHomepage(prev),
      to: normaliseHomepage(e.homepage),
    })),
  );
}

/**
 * Inserts or updates the bias axes, the categories (`topics`) and the curated sources (matched
 * on homepage URL).
 * Safe to run repeatedly. Throws before touching the database if a source list is invalid.
 *
 * Feed URLs are unique (sources_feed_url_key). When a curated entry's feed URL is held by
 * another row (a user-added source, or a curated row whose YAML entry moved or was removed),
 * the curated entry wins: the other row's feed_url is set to NULL and the row is kept, so its
 * articles and scores survive. This is the same rule migration 0006 applied. Released feeds
 * are returned and printed.
 *
 * Renamed outlets: before the upsert, a row whose url is one of an entry's
 * `previous_homepages` is moved to the entry's homepage (keeping its id), or, when a row
 * already has that homepage, merged into it (articles and raw items re-pointed, then the old
 * row deleted). Either way one row is left and no article is lost.
 *
 * Everything runs in one transaction.
 */
export async function seed(url?: string, options: SeedOptions = {}): Promise<SeedResult> {
  const entries = loadSourceLists(options.sourcesDir ?? seedSourcesDir());
  const rows = entries.map(sourceRow);
  const { db, close } = createDb(url, { max: 1 });
  try {
    return await db.transaction(async (tx) => {
      const renamed = await applyRenames(tx, renames(entries));
      const releasedFeeds = await releaseClaimedFeeds(tx, rows);
      await upsert(tx, rows);
      return { sources: rows.length, releasedFeeds, renamed };
    });
  } finally {
    await close();
  }
}

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

/** Moves or merges rows still listed under a previous homepage (see `seed`). */
async function applyRenames(
  tx: Tx,
  pairs: { from: string; to: string }[],
): Promise<SeedResult['renamed']> {
  const done: SeedResult['renamed'] = [];
  for (const { from, to } of pairs) {
    const [old] = await tx.select({ id: sources.id }).from(sources).where(eq(sources.url, from));
    if (!old) continue;
    const [current] = await tx.select({ id: sources.id }).from(sources).where(eq(sources.url, to));
    if (!current) {
      await tx.update(sources).set({ url: to }).where(eq(sources.id, old.id));
      done.push({ from, to, action: 'moved' });
      continue;
    }
    // articles.url is unique on its own, so re-pointing articles cannot collide.
    await tx.update(articles).set({ sourceId: current.id }).where(eq(articles.sourceId, old.id));
    // raw_items is unique per (source, guid): keep the new row's copy when both have one.
    await tx.execute(sql`
      UPDATE ${rawItems} AS r SET source_id = ${current.id}
      WHERE r.source_id = ${old.id}
        AND NOT EXISTS (
          SELECT 1 FROM ${rawItems} n WHERE n.source_id = ${current.id} AND n.guid = r.guid)`);
    // Cascades to the leftover raw items and the old fetch state; no article references it now.
    await tx.delete(sources).where(eq(sources.id, old.id));
    done.push({ from, to, action: 'merged' });
  }
  return done;
}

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
  await tx
    .insert(topics)
    .values(CATEGORIES.map(({ id, name }) => ({ id, name })))
    .onConflictDoUpdate({ target: topics.id, set: { name: sql`excluded.name` } });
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
        articlePath: sql`excluded.article_path`,
        // Only until it is first set: the admin dashboard owns it afterwards.
        inFreePlan: sql`coalesce(${sources.inFreePlan}, excluded.in_free_plan)`,
        isCurated: sql`excluded.is_curated`,
      },
    });
}

if (isMain(import.meta.url)) {
  const result = await seed();
  for (const r of result.renamed) {
    process.stdout.write(`${r.action} source ${r.from} into ${r.to} (previous_homepages)\n`);
  }
  for (const r of result.releasedFeeds) {
    process.stdout.write(
      `cleared feed_url ${r.feedUrl} on ${r.url} (now held by a curated source)\n`,
    );
  }
  process.stdout.write(
    `seeded ${axisSeed.length} bias axes, ${CATEGORIES.length} categories and ${result.sources} sources\n`,
  );
}
