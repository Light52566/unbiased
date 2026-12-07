import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import eslintConfig from '@unbiased/config/eslint';
import prettierConfig from '@unbiased/config/prettier';

/** @param {string} name */
const readTsconfig = (name) =>
  JSON.parse(readFileSync(new URL(`../tsconfig/${name}.json`, import.meta.url), 'utf8'));

test('eslint preset is a non-empty flat config array ending with prettier', () => {
  assert.ok(Array.isArray(eslintConfig));
  assert.ok(eslintConfig.length > 0);
  const last = eslintConfig.at(-1);
  assert.equal(last?.rules?.['max-len'], 0, 'eslint-config-prettier must be last');
});

test('prettier preset loads with the agreed options', () => {
  assert.equal(prettierConfig.singleQuote, true);
  assert.equal(prettierConfig.endOfLine, 'lf');
});

test('tsconfig presets are strict and extend base', () => {
  assert.equal(readTsconfig('base').compilerOptions.strict, true);
  for (const name of ['node', 'react']) {
    assert.equal(readTsconfig(name).extends, './base.json');
  }
});
