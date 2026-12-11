import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { SavedFeedSchema, feedSearchParams, savedFeedOrder, type SavedFeed } from './index.ts';

const turkish: SavedFeed = {
  id: 'f1',
  name: 'Türkiye, dengeli',
  filter: { countries: ['TR'], languages: ['tr'] },
  sort: 'balanced',
  balance: [1, 2, 1],
};

describe('SavedFeed', () => {
  test('accepts a named filter with a sort and balance target', () => {
    assert.deepEqual(SavedFeedSchema.parse(turkish), turkish);
    assert.deepEqual(SavedFeedSchema.parse({ ...turkish, name: '  Haberler  ' }).name, 'Haberler');
  });

  test('rejects a blank name, an invalid filter and a balance without sort "balanced"', () => {
    assert.equal(SavedFeedSchema.safeParse({ ...turkish, name: '   ' }).success, false);
    assert.equal(
      SavedFeedSchema.safeParse({ ...turkish, filter: { countries: [] } }).success,
      false,
    );
    assert.equal(SavedFeedSchema.safeParse({ ...turkish, sort: 'newest' }).success, false);
    assert.equal(SavedFeedSchema.safeParse({ ...turkish, sort: 'oldest' }).success, false);
  });

  test('gives back the feed order it was saved with', () => {
    assert.deepEqual(savedFeedOrder(turkish), { sort: 'balanced', balance: [1, 2, 1] });
    assert.deepEqual(savedFeedOrder({ sort: 'balanced' }), { sort: 'balanced' });
    assert.deepEqual(savedFeedOrder({ sort: 'newest' }), {});
    assert.equal(
      feedSearchParams({ filter: turkish.filter, order: savedFeedOrder(turkish) }).toString(),
      'countries=TR&languages=tr&sort=balanced&balance=1%2C2%2C1',
    );
  });
});
