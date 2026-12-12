// Lists against a real Postgres (CI service, or the compose database), migrated by
// @unbiased/db, through the app with a fake session. Skipped when DATABASE_URL is not set.
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// Load the app first: it extends zod with `.openapi()` before the shared schemas are built.
import { createApp } from '../src/app.js';
import { ListDetailSchema, ListSchema, ListShareSchema, SharedListSchema } from '@unbiased/shared';
import { connect, type Sql } from '../src/db.js';
import { createPgListStore } from '../src/lists/store.js';
import { as, bearerAuth } from './lists-fixtures.js';

const url = process.env.DATABASE_URL;

describe.skipIf(!url)('lists on Postgres', () => {
  let sql: Sql;
  let app: ReturnType<typeof createApp>;
  const run = randomUUID();
  const ayse = `ayse-${run}`;
  const mehmet = `mehmet-${run}`;
  const siteUrl = `https://lists-test.example/${run}/`;
  let articleId = '';

  const call = (user: string, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: as(user),
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  beforeAll(async () => {
    sql = connect(url)!;
    for (const id of [ayse, mehmet]) {
      await sql`insert into "user" (id, name, email) values (${id}, ${id}, ${`${id}@example.org`})`;
    }
    const [source] = await sql<{ id: string }[]>`
      insert into sources (name, url, country, language)
      values ('Örnek Gazete', ${siteUrl}, 'TR', 'tr') returning id`;
    const [article] = await sql<{ id: string }[]>`
      insert into articles (source_id, url, title, language, country, published_at)
      values (${source!.id}, ${`${siteUrl}haber`}, 'Meclis bütçeyi kabul etti', 'tr', 'TR',
        '2026-12-01T09:00:00Z')
      returning id`;
    articleId = article!.id;
    app = createApp({
      version: 'test',
      checkDb: async () => 'ok',
      auth: bearerAuth(),
      lists: createPgListStore(sql),
    });
  });

  afterAll(async () => {
    await sql`delete from "user" where id in ${sql([ayse, mehmet])}`;
    await sql`delete from sources where url = ${siteUrl}`;
    await sql?.end({ timeout: 1 });
  });

  it('makes exactly one default Saved list per reader', async () => {
    const store = createPgListStore(sql);
    await Promise.all([store.ensureDefault(ayse), store.ensureDefault(ayse)]);
    const res = await call(ayse, 'GET', '/lists');
    expect(res.status).toBe(200);
    const { lists } = (await res.json()) as { lists: unknown[] };
    expect(lists).toHaveLength(1);
    expect(ListSchema.parse(lists[0])).toMatchObject({ name: 'Saved', isDefault: true });
    const del = await call(ayse, 'DELETE', `/lists/${ListSchema.parse(lists[0]).id}`);
    expect(del.status).toBe(409);
  });

  it('saves an article with a note, keeps the note on re-save and removes it', async () => {
    const created = await call(ayse, 'POST', '/lists', { name: 'Bütçe' });
    expect(created.status).toBe(201);
    const list = ListSchema.parse(await created.json());
    expect(list).toMatchObject({ name: 'Bütçe', isDefault: false, itemCount: 0 });

    const item = `/lists/${list.id}/items/${articleId}`;
    expect((await call(ayse, 'PUT', item, { note: 'Sonra oku' })).status).toBe(201);
    expect((await call(ayse, 'PUT', item, {})).status).toBe(204);
    const detail = ListDetailSchema.parse(
      await (await call(ayse, 'GET', `/lists/${list.id}`)).json(),
    );
    expect(detail).toMatchObject({ itemCount: 1, items: [{ note: 'Sonra oku' }] });
    expect(detail.items[0]!.article).toMatchObject({
      id: articleId,
      title: 'Meclis bütçeyi kabul etti',
      language: 'tr',
      country: 'TR',
      source: { name: 'Örnek Gazete' },
    });

    expect((await call(ayse, 'PUT', item, { note: null })).status).toBe(204);
    const cleared = ListDetailSchema.parse(
      await (await call(ayse, 'GET', `/lists/${list.id}`)).json(),
    );
    expect(cleared.items[0]!.note).toBeNull();

    const unknown = await call(ayse, 'PUT', `/lists/${list.id}/items/${randomUUID()}`, {});
    expect(unknown.status).toBe(404);
    expect((await call(ayse, 'DELETE', item)).status).toBe(204);
    expect((await call(ayse, 'DELETE', item)).status).toBe(404);
  });

  it("does not let a reader read or edit another reader's private list", async () => {
    const list = ListSchema.parse(
      await (await call(ayse, 'POST', '/lists', { name: 'Özel' })).json(),
    );
    const item = `/lists/${list.id}/items/${articleId}`;
    expect((await call(ayse, 'PUT', item, { note: 'gizli' })).status).toBe(201);

    for (const [method, path, body] of [
      ['GET', `/lists/${list.id}`, undefined],
      ['PATCH', `/lists/${list.id}`, { name: 'Ele geçirildi' }],
      ['DELETE', `/lists/${list.id}`, undefined],
      ['PUT', item, { note: 'değişti' }],
      ['PUT', `/lists/${list.id}/items/${articleId}`, {}],
      ['DELETE', item, undefined],
    ] as const) {
      const res = await call(mehmet, method, path, body);
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    const theirs = (await (await call(mehmet, 'GET', '/lists')).json()) as {
      lists: { id: string }[];
    };
    expect(theirs.lists.map((l) => l.id)).not.toContain(list.id);

    const after = ListDetailSchema.parse(
      await (await call(ayse, 'GET', `/lists/${list.id}`)).json(),
    );
    expect(after).toMatchObject({ name: 'Özel', itemCount: 1, items: [{ note: 'gizli' }] });
  });

  it('gives every write to a list a new version, even within one millisecond', async () => {
    const list = ListSchema.parse(
      await (await call(ayse, 'POST', '/lists', { name: 'Sürüm' })).json(),
    );
    const item = `/lists/${list.id}/items/${articleId}`;
    const versionOf = async () =>
      ListSchema.parse(await (await call(ayse, 'GET', `/lists/${list.id}`)).json()).version;

    const seen = [list.version];
    for (const [method, path, body] of [
      ['PUT', item, { note: 'bir' }],
      ['PUT', item, { note: 'iki' }],
      ['PATCH', `/lists/${list.id}`, { name: 'Sürüm 2' }],
      ['DELETE', item, undefined],
    ] as const) {
      expect((await call(ayse, method, path, body)).status).toBeLessThan(300);
      seen.push(await versionOf());
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));

    // Two devices writing at once: both writes count, whatever `updatedAt` says.
    const before = await versionOf();
    await Promise.all([
      call(ayse, 'PUT', item, { note: 'telefon' }),
      call(ayse, 'PUT', item, { note: 'web' }),
    ]);
    expect(await versionOf()).toBe(before + 2);
  });

  it('renames and deletes a list with its items', async () => {
    const list = ListSchema.parse(
      await (await call(ayse, 'POST', '/lists', { name: 'Geçici' })).json(),
    );
    await call(ayse, 'PUT', `/lists/${list.id}/items/${articleId}`, {});
    const renamed = await call(ayse, 'PATCH', `/lists/${list.id}`, { name: 'Kalıcı' });
    expect(ListSchema.parse(await renamed.json())).toMatchObject({ name: 'Kalıcı', itemCount: 1 });
    expect((await call(ayse, 'DELETE', `/lists/${list.id}`)).status).toBe(204);
    const [left] = await sql<{ n: number }[]>`
      select count(*)::int as n from list_items where list_id = ${list.id}`;
    expect(left!.n).toBe(0);
  });

  it('shares a list by link without its notes, and revoking stops access', async () => {
    const list = ListSchema.parse(
      await (await call(ayse, 'POST', '/lists', { name: 'Paylaşılan' })).json(),
    );
    await call(ayse, 'PUT', `/lists/${list.id}/items/${articleId}`, { note: 'özel not' });
    const { token } = ListShareSchema.parse(
      await (await call(ayse, 'PUT', `/lists/${list.id}/share`)).json(),
    );
    expect(
      ListShareSchema.parse(await (await call(ayse, 'PUT', `/lists/${list.id}/share`)).json()),
    ).toEqual({ token });
    expect((await call(mehmet, 'DELETE', `/lists/${list.id}/share`)).status).toBe(404);

    const read = await app.request(`/shared/lists/${token}`);
    expect(read.status).toBe(200);
    const body: unknown = await read.json();
    expect(SharedListSchema.strict().parse(body)).toMatchObject({
      name: 'Paylaşılan',
      items: [{ article: { id: articleId, title: 'Meclis bütçeyi kabul etti', language: 'tr' } }],
    });
    expect(JSON.stringify(body)).not.toContain('özel not');

    expect((await call(ayse, 'DELETE', `/lists/${list.id}/share`)).status).toBe(204);
    expect((await app.request(`/shared/lists/${token}`)).status).toBe(404);
    const [row] = await sql<{ share_token: string | null }[]>`
      select share_token from lists where id = ${list.id}`;
    expect(row!.share_token).toBeNull();
  });

  it("deletes a reader's lists with the reader", async () => {
    const gone = `gone-${run}`;
    await sql`insert into "user" (id, name, email) values (${gone}, ${gone}, ${`${gone}@example.org`})`;
    await createPgListStore(sql).ensureDefault(gone);
    await sql`delete from "user" where id = ${gone}`;
    const [left] = await sql<{ n: number }[]>`
      select count(*)::int as n from lists where user_id = ${gone}`;
    expect(left!.n).toBe(0);
  });
});
