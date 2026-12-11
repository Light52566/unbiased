import { describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { as, bearerAuth } from './lists-fixtures.js';
import { memorySettingsStore, turkishSettings } from './settings-fixtures.js';

function settingsApp() {
  return createApp({
    version: 't',
    checkDb: async () => 'ok',
    auth: bearerAuth(),
    settings: memorySettingsStore(),
  });
}
type App = ReturnType<typeof settingsApp>;

const call = (app: App, user: string, method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: as(user),
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const settingsOf = async (app: App, user: string) => {
  const res = await call(app, user, 'GET', '/me/settings');
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, { data: unknown; updatedAt: string } | null>;
};

describe('/me/settings', () => {
  it('answers 401 to anonymous readers on every settings route', async () => {
    const app = settingsApp();
    for (const [method, path] of [
      ['GET', '/me/settings'],
      ['PATCH', '/me/settings'],
      ['POST', '/me/settings/import'],
    ] as const) {
      const res = await app.request(path, { method });
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it('answers 503 to a signed-in reader when there is no database', async () => {
    const app = createApp({ version: 't', checkDb: async () => 'ok', auth: bearerAuth() });
    expect((await call(app, 'ayse', 'GET', '/me/settings')).status).toBe(503);
  });

  it('starts empty', async () => {
    expect(await settingsOf(settingsApp(), 'ayse')).toEqual({
      sources: null,
      axes: null,
      savedFeeds: null,
    });
  });

  it('shows a change made on one device to the reader on every other device', async () => {
    const app = settingsApp();
    // "web" saves its axes and region…
    const patch = await call(app, 'ayse', 'PATCH', '/me/settings', {
      axes: turkishSettings.axes,
      sources: turkishSettings.sources,
    });
    expect(patch.status).toBe(200);
    // …and "phone", reading again, gets them; kinds not sent stay empty.
    const read = await settingsOf(app, 'ayse');
    expect(read.axes?.data).toEqual(turkishSettings.axes);
    expect(read.sources?.data).toEqual(turkishSettings.sources);
    expect(read.savedFeeds).toBeNull();

    // A later change replaces the kind it names and leaves the others alone.
    const axes = { version: 1, hidden: [] };
    await call(app, 'ayse', 'PATCH', '/me/settings', { axes });
    const after = await settingsOf(app, 'ayse');
    expect(after.axes?.data).toEqual(axes);
    expect(after.sources?.data).toEqual(turkishSettings.sources);
  });

  it("never shows one reader's settings to another", async () => {
    const app = settingsApp();
    await call(app, 'ayse', 'PATCH', '/me/settings', turkishSettings);
    expect(await settingsOf(app, 'mehmet')).toEqual({
      sources: null,
      axes: null,
      savedFeeds: null,
    });
  });

  it('imports local settings on first sign-in without overwriting the account', async () => {
    const app = settingsApp();
    // First device: the account is empty, so everything it has is kept.
    const first = await call(app, 'ayse', 'POST', '/me/settings/import', turkishSettings);
    expect(first.status).toBe(200);
    const imported = (await first.json()) as Record<string, { data: unknown } | null>;
    expect(imported.savedFeeds?.data).toEqual(turkishSettings.savedFeeds);

    // Second device, with its own local choice: the account's wins and comes back.
    const local = { ...turkishSettings, axes: { version: 1, hidden: [] } };
    const second = await call(app, 'ayse', 'POST', '/me/settings/import', local);
    const kept = (await second.json()) as Record<string, { data: unknown } | null>;
    expect(kept.axes?.data).toEqual(turkishSettings.axes);
  });

  it('rejects settings the app could not read back', async () => {
    const app = settingsApp();
    for (const body of [
      { axes: { version: 2, hidden: [] } },
      { sources: { ...turkishSettings.sources, region: 'tr' } },
      { savedFeeds: { version: 1, feeds: [{ id: 'x', name: '   ', filter: {}, sort: 'newest' }] } },
      { theme: 'dark' },
    ]) {
      const res = await call(app, 'ayse', 'PATCH', '/me/settings', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid_request' });
    }
    expect((await settingsOf(app, 'ayse')).axes).toBeNull();
  });

  it('documents the settings routes in the OpenAPI document', async () => {
    const doc = (await (await settingsApp().request('/openapi.json')).json()) as {
      paths: Record<string, Record<string, unknown>>;
    };
    expect(Object.keys(doc.paths['/me/settings'] ?? {})).toEqual(['get', 'patch']);
    expect(doc.paths['/me/settings/import']).toHaveProperty('post');
  });
});
