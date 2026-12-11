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

  test('keeps per-axis balance targets and gives them back in the feed order', () => {
    const perAxis: SavedFeed = { ...turkish, axisBalance: { government_alignment: [2, 1, 2] } };
    assert.deepEqual(SavedFeedSchema.parse(perAxis), perAxis);
    assert.deepEqual(savedFeedOrder(perAxis), {
      sort: 'balanced',
      balance: [1, 2, 1],
      axisBalance: { government_alignment: [2, 1, 2] },
    });
    assert.equal(
      feedSearchParams({ order: savedFeedOrder(perAxis) }).toString(),
      'sort=balanced&balance=1%2C2%2C1&balance.government_alignment=2%2C1%2C2',
    );
    assert.deepEqual(savedFeedOrder({ sort: 'balanced', axisBalance: {} }), { sort: 'balanced' });
  });

  test('still accepts a feed saved without axisBalance and rejects a bad one', () => {
    const legacy = { id: 'f0', name: 'Eski', filter: {}, sort: 'balanced', balance: [1, 1, 1] };
    assert.deepEqual(SavedFeedSchema.parse(legacy), legacy);
    assert.equal(SavedFeedSchema.parse(legacy).axisBalance, undefined);
    const accepts = (axisBalance: unknown, sort = 'balanced') =>
      SavedFeedSchema.safeParse({ ...legacy, balance: undefined, sort, axisBalance }).success;
    assert.equal(accepts({ economic: [1, 1, 1] }), true);
    assert.equal(accepts({ economic: [1, 1, 1] }, 'newest'), false);
    assert.equal(accepts({ nonsense: [1, 1, 1] }), false);
    assert.equal(accepts({ economic: [0, 0, 0] }), false);
  });
});
