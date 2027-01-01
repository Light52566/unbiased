import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { countSnippetWords, PlanUsageSchema } from './plan.ts';

describe('PlanUsageSchema', () => {
  const usage = {
    plan: { id: 'gold', snippetWordsPerMonth: 1000, customSources: 0, allSources: true },
    snippetWords: { used: 0, limit: 1000, resetsAt: '2027-01-01T00:00:00.000Z' },
    customSources: { used: 0, limit: 0 },
  };

  it('reads storeSubscription, and takes false from a server that leaves it out', () => {
    assert.equal(
      PlanUsageSchema.parse({ ...usage, storeSubscription: true }).storeSubscription,
      true,
    );
    assert.equal(PlanUsageSchema.parse(usage).storeSubscription, false);
  });
});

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
