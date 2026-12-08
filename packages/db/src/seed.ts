import { sql } from 'drizzle-orm';
import type { AxisId } from '@unbiased/shared';

import { createDb } from './client.ts';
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

/**
 * Inserts or updates the bias axes and the curated sources (matched on homepage URL).
 * Safe to run repeatedly. Throws before touching the database if a source list is invalid.
 */
export async function seed(url?: string, options: SeedOptions = {}): Promise<{ sources: number }> {
  const rows = loadSourceLists(options.sourcesDir ?? sourcesDir).map(sourceRow);
  const { db, close } = createDb(url, { max: 1 });
  try {
    await db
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
    if (rows.length) {
      await db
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
    return { sources: rows.length };
  } finally {
    await close();
  }
}

if (isMain(import.meta.url)) {
  const result = await seed();
  process.stdout.write(`seeded ${axisSeed.length} bias axes and ${result.sources} sources\n`);
}
