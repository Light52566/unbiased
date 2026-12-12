// Synced settings against a real Postgres (CI service, or the compose database), migrated by
// @unbiased/db, through the app with a fake session. Skipped when DATABASE_URL is not set.
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// Load the app first: it extends zod with `.openapi()` before the shared schemas are built.
import { createApp } from '../src/app.js';
import { UserSettingsSchema } from '@unbiased/shared';
import { connect, type Sql } from '../src/db.js';
import { createPgSettingsStore } from '../src/settings/store.js';
import { as, bearerAuth } from './lists-fixtures.js';
import { turkishSettings } from './settings-fixtures.js';

const url = process.env.DATABASE_URL;

describe.skipIf(!url)('settings on Postgres', () => {
  let sql: Sql;
  let app: ReturnType<typeof createApp>;
  const run = randomUUID();
  const ayse = `ayse-${run}`;
  const mehmet = `mehmet-${run}`;

  const call = async (user: string, method: string, path: string, body?: unknown) => {
    const res = await app.request(path, {
      method,
      headers: as(user),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    return UserSettingsSchema.parse(await res.json());
  };

  beforeAll(async () => {
    sql = connect(url)!;
    for (const id of [ayse, mehmet]) {
      await sql`insert into "user" (id, name, email) values (${id}, ${id}, ${`${id}@example.org`})`;
    }
    app = createApp({
      version: 'test',
      checkDb: async () => 'ok',
      auth: bearerAuth(),
      settings: createPgSettingsStore(sql),
    });
  });

  afterAll(async () => {
    await sql`delete from "user" where id in ${sql([ayse, mehmet])}`;
    await sql?.end({ timeout: 1 });
  });

  it('imports once, then syncs changes across devices, per reader', async () => {
    const imported = await call(ayse, 'POST', '/me/settings/import', turkishSettings);
    expect(imported.sources?.data).toEqual(turkishSettings.sources);
    expect(imported.savedFeeds?.data).toEqual(turkishSettings.savedFeeds);

    // A second device's import keeps what the account has.
    const again = await call(ayse, 'POST', '/me/settings/import', {
      axes: { version: 1, hidden: [] },
    });
    expect(again.axes?.data).toEqual(turkishSettings.axes);

    // A change on one device is what every device reads next.
    const axes = { version: 1 as const, hidden: ['economic', 'social'] };
    await call(ayse, 'PATCH', '/me/settings', { axes });
    const read = await call(ayse, 'GET', '/me/settings');
    expect(read.axes?.data).toEqual(axes);
    expect(read.sources?.data).toEqual(turkishSettings.sources);
    expect(Date.parse(read.axes!.updatedAt)).toBeGreaterThanOrEqual(
      Date.parse(imported.axes!.updatedAt),
    );

    expect(await call(mehmet, 'GET', '/me/settings')).toEqual({
      sources: null,
      axes: null,
      savedFeeds: null,
    });
  });

  it('refuses a stale PATCH and leaves the stored settings as they were', async () => {
    const reader = `stale-${run}`;
    await sql`insert into "user" (id, name, email) values (${reader}, ${reader}, ${`${reader}@example.org`})`;
    try {
      const seen = (await call(reader, 'PATCH', '/me/settings', { axes: turkishSettings.axes }))
        .axes!.updatedAt;
      // Back to back, so likely in the same millisecond: the version must still move on.
      const won = await call(reader, 'PATCH', '/me/settings', {
        axes: { version: 1, hidden: [] },
        ifUpdatedAt: { axes: seen },
      });
      expect(won.axes!.updatedAt).not.toBe(seen);

      const send = (body: unknown) =>
        app.request('/me/settings', {
          method: 'PATCH',
          headers: as(reader),
          body: JSON.stringify(body),
        });
      const stale = await send({
        axes: { version: 1, hidden: ['social'] },
        savedFeeds: turkishSettings.savedFeeds,
        ifUpdatedAt: { axes: seen },
      });
      expect(stale.status).toBe(409);
      const body = (await stale.json()) as { settings: unknown };
      expect(UserSettingsSchema.parse(body.settings)).toEqual(won);
      expect(await call(reader, 'GET', '/me/settings')).toEqual(won);

      // Expecting no saved feeds while another device created them is refused too, and
      // the other kind in the same request is rolled back.
      await call(reader, 'PATCH', '/me/settings', { savedFeeds: turkishSettings.savedFeeds });
      const now = await call(reader, 'GET', '/me/settings');
      const late = await send({
        axes: { version: 1, hidden: ['social'] },
        savedFeeds: { version: 1, feeds: [] },
        ifUpdatedAt: { axes: now.axes!.updatedAt, savedFeeds: null },
      });
      expect(late.status).toBe(409);
      expect(await call(reader, 'GET', '/me/settings')).toEqual(now);
    } finally {
      await sql`delete from "user" where id = ${reader}`;
    }
  });

  it('drops a reader’s settings with their account', async () => {
    const gone = `gone-${run}`;
    await sql`insert into "user" (id, name, email) values (${gone}, ${gone}, ${`${gone}@example.org`})`;
    await call(gone, 'PATCH', '/me/settings', { axes: turkishSettings.axes });
    await sql`delete from "user" where id = ${gone}`;
    const [row] = await sql`select count(*)::int as n from user_settings where user_id = ${gone}`;
    expect(row!.n).toBe(0);
  });
});
