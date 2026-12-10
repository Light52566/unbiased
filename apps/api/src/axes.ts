import { z } from '@hono/zod-openapi';
import { AXIS_IDS, AxisSchema as SharedAxisSchema, type Axis } from '@unbiased/shared';

import type { Sql } from './db.js';

/**
 * Cache-Control for a successful GET /axes. The axes are nearly static: clients and shared
 * caches reuse the list for 5 minutes, then may serve it stale for a day while revalidating.
 */
export const AXES_CACHE_CONTROL = 'public, max-age=300, stale-while-revalidate=86400';

/** Reads every bias axis, in the order of AXIS_IDS. */
export type ListAxes = () => Promise<Axis[]>;

export const AxisSchema = SharedAxisSchema.openapi('Axis');

export const AxisListSchema = z
  .object({
    axes: z.array(AxisSchema).openapi({
      description:
        'Every bias axis. Names, descriptions and pole labels are keyed by locale (`en` is always present).',
    }),
  })
  .openapi('AxisList');
export type AxisList = z.infer<typeof AxisListSchema>;

interface AxisRow {
  id: Axis['id'];
  name: Axis['name'];
  description: Axis['description'];
  negative_pole: Axis['negativePole'];
  positive_pole: Axis['positivePole'];
}

/** Axis list backed by Postgres (rows written by `pnpm --filter @unbiased/db seed`). */
export function makeListAxes(sql: Sql): ListAxes {
  const ids = [...AXIS_IDS];
  return async () => {
    const rows = await sql<AxisRow[]>`
      select id, name, description, negative_pole, positive_pole
      from bias_axes
      where id = any(${ids}::text[])
      order by array_position(${ids}::text[], id)
    `;
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description,
      negativePole: row.negative_pole,
      positivePole: row.positive_pole,
    }));
  };
}
