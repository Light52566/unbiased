import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// CommonJS entry point of the web image (infra/prod/web.Dockerfile).
const { resolveStaticFile } = jest.requireActual<{
  resolveStaticFile(clientDir: string, urlPath: string): string | null;
}>('../../server.js');

describe('resolveStaticFile', () => {
  let dist: string;
  let client: string;

  beforeAll(() => {
    dist = fs.mkdtempSync(path.join(os.tmpdir(), 'web-'));
    client = path.join(dist, 'client');
    fs.mkdirSync(path.join(client, '_expo', 'static'), { recursive: true });
    fs.writeFileSync(path.join(client, '_expo', 'static', 'entry.js'), '');
    fs.writeFileSync(path.join(client, 'favicon.ico'), '');
    fs.mkdirSync(path.join(dist, 'server'));
    fs.writeFileSync(path.join(dist, 'server', 'secret.json'), '{}');
  });
  afterAll(() => fs.rmSync(dist, { recursive: true, force: true }));

  it('serves files under the client folder', () => {
    expect(resolveStaticFile(client, '/_expo/static/entry.js?v=1')).toBe(
      path.join(client, '_expo', 'static', 'entry.js'),
    );
    expect(resolveStaticFile(client, '/favicon.ico')).toBe(path.join(client, 'favicon.ico'));
  });

  it('leaves pages and folders to the Expo handler', () => {
    expect(resolveStaticFile(client, '/')).toBeNull();
    expect(resolveStaticFile(client, '/_expo')).toBeNull();
    expect(resolveStaticFile(client, `/story/${encodeURIComponent('çığ')}`)).toBeNull();
  });

  it.each([
    '/../server/secret.json',
    '/%2e%2e/server/secret.json',
    '/_expo/..%2F..%2Fserver%2Fsecret.json',
    '/..\\server\\secret.json',
    '/%00',
    '/%E0%A4%A',
  ])('refuses %s', (urlPath) => {
    expect(resolveStaticFile(client, urlPath)).toBeNull();
  });
});
