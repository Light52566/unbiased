import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { countSnippetWords } from './plan.ts';

describe('countSnippetWords', () => {
  it('counts words in any language', () => {
    assert.equal(countSnippetWords('Merkez Bankası faizi yüzde 42,5 yaptı.'), 7);
    assert.equal(countSnippetWords('  Taxes will be cut.\n'), 4);
    assert.equal(countSnippetWords('Ceny wzrosną, mówi rząd'), 4);
    assert.equal(countSnippetWords(' \n'), 0);
  });

  it('charges text without spaces by its length, so it cannot pass as one word', () => {
    assert.equal(countSnippetWords('中'.repeat(200)), 10);
    assert.equal(countSnippetWords('!'.repeat(20_000)), 1000);
  });
});
