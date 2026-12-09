// Guards the beta deploy (#334): the `migrate` service must seed the curated sources after
// migrating, and the API image must ship data/sources/ where the compiled seed looks for it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { posix, relative } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parse } from 'yaml';

import { sourcesDir } from './source-list.ts';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path: string) => readFileSync(`${repoRoot}${path}`, 'utf8');

/** Where the image puts the compiled db package (`COPY --from=build /db ./db`, WORKDIR /app). */
const imageDbDist = '/app/db/dist';

describe('prod migrate service', () => {
  it('runs the seed after the migrations', () => {
    const compose = parse(read('infra/prod/compose.yml')) as {
      services: { migrate: { command: string[] } };
    };
    const command = compose.services.migrate.command.join(' ');
    const migrate = command.indexOf('node db/dist/migrate.js');
    const seed = command.indexOf('node db/dist/seed.js');
    assert.ok(migrate >= 0, `migrate service does not run migrate.js: ${command}`);
    assert.ok(seed > migrate, `migrate service does not run seed.js after migrate.js: ${command}`);
    // The seed must not run when the migrations failed.
    assert.match(command.slice(migrate, seed), /&&/);
  });
});

describe('API image', () => {
  it('ships data/sources/ where the compiled seed resolves it', () => {
    // dist/ sits where src/ does, so the same relative path applies inside the image.
    const rel = relative(fileURLToPath(new URL('.', import.meta.url)), sourcesDir);
    const expected = posix.resolve(imageDbDist, rel.split('\\').join('/'));
    const dockerfile = read('apps/api/Dockerfile');
    const copies = [...dockerfile.matchAll(/^COPY --from=build \/repo\/data\/sources\s+(\S+)/gm)];
    assert.equal(copies.length, 1, 'apps/api/Dockerfile must COPY /repo/data/sources');
    assert.equal(posix.resolve('/app', copies[0]![1]!).replace(/\/$/, ''), expected);
  });
});
