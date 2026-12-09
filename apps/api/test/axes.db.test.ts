// GET /axes against a real Postgres (CI service, or the compose database), migrated by
// @unbiased/db. Skipped when DATABASE_URL is not set.
//
// The test database is not seeded, and other suites may seed it, so this inserts the axes only
// when they are missing and checks shape and order rather than exact wording.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// Load the app first: it extends zod with `.openapi()` before the shared schemas are built.
import { createApp } from '../src/app.js';
import { AxisListSchema, makeListAxes } from '../src/axes.js';
import { connect, type Sql } from '../src/db.js';
import { AXIS_IDS } from '@unbiased/shared';

const url = process.env.DATABASE_URL;

describe.skipIf(!url)('GET /axes on Postgres', () => {
  let sql: Sql;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    sql = connect(url)!;
    app = createApp({ version: 'test', checkDb: async () => 'ok', listAxes: makeListAxes(sql) });
    // Reverse order, so the test shows the API orders by AXIS_IDS rather than insertion.
    for (const id of [...AXIS_IDS].reverse()) {
      const text = (en: string, tr: string) => sql.json({ en: `${en} ${id}`, tr: `${tr} ${id}` });
      await sql`
        insert into bias_axes (id, name, description, negative_pole, positive_pole)
        values (${id}, ${text('Name', 'Ad')}, ${text('Description', 'Açıklama')},
          ${text('Negative', 'Olumsuz uç')}, ${text('Positive', 'Olumlu uç')})
        on conflict (id) do nothing`;
    }
  });

  afterAll(async () => {
    await sql?.end({ timeout: 1 });
  });

  it('returns every axis in AXIS_IDS order with en and tr labels', async () => {
    const res = await app.request('/axes');
    expect(res.status).toBe(200);
    const { axes } = AxisListSchema.parse(await res.json());
    expect(axes.map((a) => a.id)).toEqual([...AXIS_IDS]);
    for (const axis of axes) {
      for (const text of [axis.name, axis.description, axis.negativePole, axis.positivePole]) {
        expect(text.en).toBeTruthy();
        expect(text.tr).toBeTruthy();
      }
    }
  });
});
