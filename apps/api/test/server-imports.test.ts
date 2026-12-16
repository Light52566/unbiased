import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// server.ts starts listening as soon as it is imported, so this loads its imports instead,
// in the same order and in this test file's fresh module graph. A module that pulls in
// @unbiased/shared before zod is extended with `.openapi()` makes a later import throw,
// which is how the API crashed on start (issue: web app "couldn't load stories").
const serverPath = fileURLToPath(new URL('../src/server.ts', import.meta.url));
const specifiers = [
  ...readFileSync(serverPath, 'utf8').matchAll(/^import\s(?:[^'"]*?\sfrom\s)?'([^']+)';/gms),
]
  .map((m) => m[1]!)
  .map((s) => (s.startsWith('./') ? new URL(`../src/${s.slice(2)}`, import.meta.url).href : s));

describe('server.ts imports', () => {
  it('finds the imports', () => {
    expect(specifiers.length).toBeGreaterThan(10);
    expect(specifiers).toContain(new URL('../src/app.js', import.meta.url).href);
  });

  it('load in order without throwing', async () => {
    for (const specifier of specifiers) {
      await expect(import(/* @vite-ignore */ specifier), specifier).resolves.toBeDefined();
    }
  });
});
