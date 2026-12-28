import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { AccountExport, AccountStore } from '../src/account/store.js';
import { AccountExportSchema, RECENT_SIGN_IN_MAX_AGE_MS } from '../src/account/routes.js';
import { as, bearerAuth } from './lists-fixtures.js';

const exported = (id: string): AccountExport => ({
  exportedAt: '2026-12-15T10:00:00.000Z',
  user: {
    id,
    name: 'Ayşe',
    email: `${id}@example.org`,
    emailVerified: true,
    createdAt: '2026-11-01T08:00:00.000Z',
  },
  signInMethods: [],
  sessions: [],
  lists: [],
  settings: [],
  plan: null,
  snippetUsage: [],
  ownSources: [],
  feedback: [],
});

function fakeStore() {
  const accounts = new Set(['ayse']);
  const deleted: string[] = [];
  const store: AccountStore = {
    export: async (id) => (accounts.has(id) ? exported(id) : null),
    delete: async (id) => {
      deleted.push(id);
      return accounts.delete(id);
    },
  };
  return { store, deleted };
}

const make = (account?: AccountStore, signedInAgoMs = 0) =>
  createApp({ version: 't', checkDb: async () => 'ok', auth: bearerAuth(signedInAgoMs), account });
const del = (app: ReturnType<typeof make>, body: unknown, user?: string) =>
  app.request('/me', {
    method: 'DELETE',
    headers: user ? as(user) : { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('GET /me/export', () => {
  it('needs a signed-in reader', async () => {
    expect((await make(fakeStore().store).request('/me/export')).status).toBe(401);
  });

  it("downloads the reader's data as a JSON file", async () => {
    const res = await make(fakeStore().store).request('/me/export', { headers: as('ayse') });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toMatch(/attachment/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = AccountExportSchema.parse(await res.json());
    expect(body.user).toMatchObject({ id: 'ayse', name: 'Ayşe' });
  });

  it('answers 404 for an account that is gone and 503 without a database', async () => {
    expect((await make(fakeStore().store).request('/me/export', { headers: as('x') })).status).toBe(
      404,
    );
    expect((await make().request('/me/export', { headers: as('ayse') })).status).toBe(503);
  });
});

describe('DELETE /me', () => {
  it('needs a signed-in reader', async () => {
    const { store, deleted } = fakeStore();
    expect((await del(make(store), { confirm: true })).status).toBe(401);
    expect(deleted).toEqual([]);
  });

  it('needs the confirmation', async () => {
    const { store, deleted } = fakeStore();
    expect((await del(make(store), {}, 'ayse')).status).toBe(400);
    expect((await del(make(store), { confirm: 'yes' }, 'ayse')).status).toBe(400);
    expect(deleted).toEqual([]);
  });

  it("erases only the signed-in reader's account", async () => {
    const { store, deleted } = fakeStore();
    const app = make(store);
    const res = await del(app, { confirm: true }, 'ayse');
    expect(res.status).toBe(204);
    expect(deleted).toEqual(['ayse']);
    expect((await del(app, { confirm: true }, 'ayse')).status).toBe(404);
  });

  it('rejects a sign-in older than the recent-sign-in window', async () => {
    const { store, deleted } = fakeStore();
    const res = await del(
      make(store, RECENT_SIGN_IN_MAX_AGE_MS + 60_000),
      { confirm: true },
      'ayse',
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: 'reauthentication_required',
      message: expect.stringMatching(/sign in again/i),
    });
    expect(deleted).toEqual([]);
  });

  it('accepts a sign-in inside the window', async () => {
    const { store, deleted } = fakeStore();
    const res = await del(
      make(store, RECENT_SIGN_IN_MAX_AGE_MS - 60_000),
      { confirm: true },
      'ayse',
    );
    expect(res.status).toBe(204);
    expect(deleted).toEqual(['ayse']);
  });
});
