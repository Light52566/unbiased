import { randomUUID } from 'node:crypto';

import { memoryAdapter } from 'better-auth/adapters/memory';
import { describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { createAuth, type MagicLinkEmail } from '../src/auth.js';
import { as, bearerAuth, memoryListStore } from './lists-fixtures.js';

const ARTICLE = randomUUID();

function listApp() {
  return createApp({
    version: 't',
    checkDb: async () => 'ok',
    auth: bearerAuth(),
    lists: memoryListStore([ARTICLE]),
  });
}
type App = ReturnType<typeof listApp>;

const call = (app: App, user: string, method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: as(user),
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function createList(app: App, user: string, name: string) {
  const res = await call(app, user, 'POST', '/lists', { name });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; name: string };
}

describe('/lists', () => {
  it('answers 401 to anonymous readers on every list route', async () => {
    const app = listApp();
    const id = randomUUID();
    for (const [method, path] of [
      ['GET', '/lists'],
      ['POST', '/lists'],
      ['GET', `/lists/${id}`],
      ['PATCH', `/lists/${id}`],
      ['DELETE', `/lists/${id}`],
      ['PUT', `/lists/${id}/items/${ARTICLE}`],
      ['DELETE', `/lists/${id}/items/${ARTICLE}`],
    ] as const) {
      const res = await app.request(path, { method });
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it('answers 503 to a signed-in reader when there is no database', async () => {
    const app = createApp({ version: 't', checkDb: async () => 'ok', auth: bearerAuth() });
    expect((await call(app, 'ayse', 'GET', '/lists')).status).toBe(503);
  });

  it('gives every reader a default Saved list that cannot be deleted', async () => {
    const app = listApp();
    const res = await call(app, 'ayse', 'GET', '/lists');
    expect(res.status).toBe(200);
    const { lists } = (await res.json()) as { lists: { id: string; isDefault: boolean }[] };
    expect(lists).toEqual([expect.objectContaining({ name: 'Saved', isDefault: true })]);
    const del = await call(app, 'ayse', 'DELETE', `/lists/${lists[0]!.id}`);
    expect(del.status).toBe(409);
    expect(await del.json()).toMatchObject({ error: 'default_list' });
    // Asking again does not make a second one.
    const again = (await (await call(app, 'ayse', 'GET', '/lists')).json()) as { lists: [] };
    expect(again.lists).toHaveLength(1);
  });

  it('creates, renames, fills and deletes a list', async () => {
    const app = listApp();
    const list = await createList(app, 'ayse', '  Seçim haberleri  ');
    expect(list.name).toBe('Seçim haberleri');

    const renamed = await call(app, 'ayse', 'PATCH', `/lists/${list.id}`, { name: 'Seçim 2028' });
    expect(await renamed.json()).toMatchObject({ name: 'Seçim 2028' });

    const item = `/lists/${list.id}/items/${ARTICLE}`;
    expect((await call(app, 'ayse', 'PUT', item, { note: 'Oku' })).status).toBe(201);
    expect((await call(app, 'ayse', 'PUT', item, {})).status).toBe(204);
    const detail = await (await call(app, 'ayse', 'GET', `/lists/${list.id}`)).json();
    expect(detail).toMatchObject({
      itemCount: 1,
      items: [{ article: { id: ARTICLE }, note: 'Oku' }],
    });

    expect((await call(app, 'ayse', 'DELETE', item)).status).toBe(204);
    expect((await call(app, 'ayse', 'DELETE', item)).status).toBe(404);
    expect((await call(app, 'ayse', 'DELETE', `/lists/${list.id}`)).status).toBe(204);
    expect((await call(app, 'ayse', 'GET', `/lists/${list.id}`)).status).toBe(404);
  });

  it('gives back-to-back writes to a list different versions', async () => {
    const app = listApp();
    const list = (await (await call(app, 'ayse', 'POST', '/lists', { name: 'Sürüm' })).json()) as {
      id: string;
      version: number;
    };
    const item = `/lists/${list.id}/items/${ARTICLE}`;
    const seen = [list.version];
    for (const [method, path, body] of [
      ['PUT', item, { note: 'bir' }],
      ['PUT', item, { note: 'iki' }],
      ['PATCH', `/lists/${list.id}`, { name: 'Sürüm 2' }],
      ['DELETE', item, undefined],
    ] as const) {
      expect((await call(app, 'ayse', method, path, body)).status).toBeLessThan(300);
      const read = await call(app, 'ayse', 'GET', `/lists/${list.id}`);
      seen.push(((await read.json()) as { version: number }).version);
    }
    expect(seen).toEqual([1, 2, 3, 4, 5]);
  });

  it('documents the list version in the OpenAPI document', async () => {
    const doc = (await (await listApp().request('/openapi.json')).json()) as {
      components: { schemas: Record<string, { required?: string[] }> };
    };
    expect(doc.components.schemas.List?.required).toContain('version');
    expect(doc.components.schemas.ListDetail?.required).toContain('version');
  });

  it('rejects blank or long names, unknown fields, bad ids and unknown articles', async () => {
    const app = listApp();
    expect((await call(app, 'ayse', 'POST', '/lists', { name: '   ' })).status).toBe(400);
    expect((await call(app, 'ayse', 'POST', '/lists', { name: 'x'.repeat(101) })).status).toBe(400);
    expect((await call(app, 'ayse', 'POST', '/lists', { name: 'a', public: true })).status).toBe(
      400,
    );
    expect((await call(app, 'ayse', 'GET', '/lists/not-a-uuid')).status).toBe(400);
    const list = await createList(app, 'ayse', 'Okunacaklar');
    const unknown = await call(app, 'ayse', 'PUT', `/lists/${list.id}/items/${randomUUID()}`, {});
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ message: 'No article has this id' });
    const long = await call(app, 'ayse', 'PUT', `/lists/${list.id}/items/${ARTICLE}`, {
      note: 'x'.repeat(1001),
    });
    expect(long.status).toBe(400);
  });

  it("does not let a reader read or edit another reader's lists", async () => {
    const app = listApp();
    const mine = await createList(app, 'ayse', 'Özel');
    const item = `/lists/${mine.id}/items/${ARTICLE}`;
    expect((await call(app, 'ayse', 'PUT', item, { note: 'gizli' })).status).toBe(201);

    // Every route answers 404, the same as for a list that does not exist.
    for (const [method, path, body] of [
      ['GET', `/lists/${mine.id}`, undefined],
      ['PATCH', `/lists/${mine.id}`, { name: 'Ele geçirildi' }],
      ['DELETE', `/lists/${mine.id}`, undefined],
      ['PUT', item, { note: 'değişti' }],
      ['DELETE', item, undefined],
    ] as const) {
      const res = await call(app, 'mehmet', method, path, body);
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(await res.json()).toMatchObject({ error: 'not_found' });
    }
    const theirs = (await (await call(app, 'mehmet', 'GET', '/lists')).json()) as {
      lists: { id: string }[];
    };
    expect(theirs.lists.map((l) => l.id)).not.toContain(mine.id);

    // Ayşe's list is as she left it.
    const after = await (await call(app, 'ayse', 'GET', `/lists/${mine.id}`)).json();
    expect(after).toMatchObject({ name: 'Özel', items: [{ note: 'gizli' }] });
  });
});

describe('sharing a list by link', () => {
  it('shows the list to anyone with the link, without the notes, until it is revoked', async () => {
    const app = listApp();
    const list = await createList(app, 'ayse', 'Seçim haberleri');
    await call(app, 'ayse', 'PUT', `/lists/${list.id}/items/${ARTICLE}`, { note: 'gizli not' });

    const shared = await call(app, 'ayse', 'PUT', `/lists/${list.id}/share`);
    expect(shared.status).toBe(200);
    const { token } = (await shared.json()) as { token: string };
    expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    // Sharing again keeps the link.
    const again = await call(app, 'ayse', 'PUT', `/lists/${list.id}/share`);
    expect(await again.json()).toEqual({ token });

    // No session needed.
    const read = await app.request(`/shared/lists/${token}`);
    expect(read.status).toBe(200);
    expect(read.headers.get('cache-control')).toBe('no-store');
    const body = await read.json();
    expect(body).toMatchObject({
      name: 'Seçim haberleri',
      isDefault: false,
      items: [{ article: { id: ARTICLE, language: 'tr' } }],
    });
    expect(JSON.stringify(body)).not.toContain('gizli not');
    expect(JSON.stringify(body)).not.toContain('ayse');

    // Revoking stops access, and a new share gives a new link.
    expect((await call(app, 'ayse', 'DELETE', `/lists/${list.id}/share`)).status).toBe(204);
    const revoked = await app.request(`/shared/lists/${token}`);
    expect(revoked.status).toBe(404);
    expect(await revoked.json()).toMatchObject({ error: 'not_found' });
    const reshared = await call(app, 'ayse', 'PUT', `/lists/${list.id}/share`);
    const { token: next } = (await reshared.json()) as { token: string };
    expect(next).not.toBe(token);
    expect((await app.request(`/shared/lists/${token}`)).status).toBe(404);
    expect((await app.request(`/shared/lists/${next}`)).status).toBe(200);
  });

  it("does not let a reader share or revoke another reader's list", async () => {
    const app = listApp();
    const mine = await createList(app, 'ayse', 'Özel');
    const { token } = (await (
      await call(app, 'ayse', 'PUT', `/lists/${mine.id}/share`)
    ).json()) as {
      token: string;
    };
    for (const method of ['PUT', 'DELETE']) {
      const res = await call(app, 'mehmet', method, `/lists/${mine.id}/share`);
      expect(res.status, method).toBe(404);
    }
    expect((await app.request(`/shared/lists/${token}`)).status).toBe(200);
    for (const method of ['PUT', 'DELETE']) {
      expect((await app.request(`/lists/${mine.id}/share`, { method })).status).toBe(401);
    }
  });

  it('answers 404 to unknown tokens and 400 to malformed ones', async () => {
    const app = listApp();
    expect((await app.request(`/shared/lists/${'a'.repeat(32)}`)).status).toBe(404);
    expect((await app.request('/shared/lists/short')).status).toBe(400);
    expect((await app.request(`/shared/lists/${'a'.repeat(31)}%2F`)).status).toBe(400);
  });
});

describe('sign-up', () => {
  it('runs onUserCreated once for a new reader', async () => {
    const sent: MagicLinkEmail[] = [];
    const created: string[] = [];
    const { service } = createAuth({
      config: {
        secret: 'test-secret-that-is-long-enough-for-better-auth',
        apiUrl: 'http://api.test/api',
        magicLink: { smtpUrl: 'smtp://unused', from: 'noreply@example.org' },
      },
      database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
      sendMagicLink: async (email) => {
        sent.push(email);
      },
      onUserCreated: async (id) => {
        created.push(id);
      },
    });
    const app = createApp({ version: 't', checkDb: async () => 'ok', auth: service });
    for (let i = 0; i < 2; i++) {
      await app.request('http://api.test/auth/sign-in/magic-link', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'okur@example.org' }),
      });
      const link = new URL(sent.at(-1)!.url);
      await app.request(`http://api.test/auth/magic-link/verify${link.search}`);
    }
    expect(created).toHaveLength(1);
  });

  it('still signs the reader in when onUserCreated fails', async () => {
    const sent: MagicLinkEmail[] = [];
    const { service } = createAuth({
      config: {
        secret: 'test-secret-that-is-long-enough-for-better-auth',
        apiUrl: 'http://api.test/api',
        magicLink: { smtpUrl: 'smtp://unused', from: 'noreply@example.org' },
      },
      database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
      sendMagicLink: async (email) => {
        sent.push(email);
      },
      onUserCreated: async () => {
        throw new Error('database down');
      },
    });
    const app = createApp({ version: 't', checkDb: async () => 'ok', auth: service });
    await app.request('http://api.test/auth/sign-in/magic-link', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'okur@example.org' }),
    });
    const link = new URL(sent.at(-1)!.url);
    const verify = await app.request(`http://api.test/auth/magic-link/verify${link.search}`);
    expect(verify.headers.getSetCookie().join(';')).toMatch(/session_token=/);
  });
});
