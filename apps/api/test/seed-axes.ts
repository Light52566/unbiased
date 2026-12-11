import { AXIS_IDS } from '@unbiased/shared';
import type { Sql } from '../src/db.js';

/**
 * Makes sure every axis in AXIS_IDS has a bias_axes row, so suites can insert scores
 * (which reference bias_axes) on a test database that has not been seeded yet.
 * Idempotent: existing rows are left untouched.
 */
export async function seedAxes(sql: Sql): Promise<void> {
  for (const id of AXIS_IDS) {
    const text = sql.json({ en: id, tr: id });
    await sql`
      insert into bias_axes (id, name, description, negative_pole, positive_pole)
      values (${id}, ${text}, ${text}, ${text}, ${text})
      on conflict (id) do nothing`;
  }
}
