import { sql } from 'drizzle-orm';
import type { AxisId } from '@unbiased/shared';

import { createDb } from './client.ts';
import { isMain } from './is-main.ts';
import { biasAxes } from './schema.ts';

type AxisRow = typeof biasAxes.$inferInsert;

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

/** Inserts or updates the bias axes. Safe to run repeatedly. */
export async function seed(url?: string): Promise<void> {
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
  } finally {
    await close();
  }
}

if (isMain(import.meta.url)) {
  await seed();
  process.stdout.write(`seeded ${axisSeed.length} bias axes\n`);
}
