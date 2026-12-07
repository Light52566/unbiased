import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { migrationsFolder } from './migrate.ts';

// The API image runs the compiled dist/migrate.js, which resolves drizzle/ the same way
// (one level up), so this also guards the layout the `migrate` service relies on.
describe('migrationsFolder', () => {
  it('points at the generated drizzle migrations', () => {
    assert.ok(existsSync(join(migrationsFolder, 'meta', '_journal.json')));
    assert.ok(existsSync(join(migrationsFolder, '0000_init.sql')));
  });
});
