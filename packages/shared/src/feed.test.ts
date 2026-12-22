import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import * as fc from 'fast-check';

import {
  balanceTargets,
  DEFAULT_BALANCE_WEIGHTS,
  feedQueryKey,
  feedSearchParams,
  filterFromSearchParams,
  orderFromSearchParams,
  type FeedFilterSearchParams,
  type FeedOrder,
  type FeedOrderSearchParams,
  type Filter,
} from './index.ts';
import { filterArb } from './testing.ts';

/** A query string the way a server or router sees it: one string per key. */
const decode = (query: URLSearchParams) =>
  filterFromSearchParams(Object.fromEntries(query) as FeedFilterSearchParams, query.keys());

/**
 * `dateRange: {}` bounds nothing, so it has no query params and decodes to no dateRange.
 * Drop it to get the Filter a round trip should give back.
 */
const withoutEmptyDateRange = ({ dateRange, ...rest }: Filter): Filter =>
  dateRange && Object.keys(dateRange).length > 0 ? { ...rest, dateRange } : rest;

// A Turkish-language feed, filtered on every field.
const turkish: Filter = {
  sourceIds: ['0b6f0d6e-1c1a-4a57-9a4e-6f4f0f0d2a10'],
  countries: ['TR'],
  languages: ['tr'],
  dateRange: { from: '2026-12-01T00:00:00+03:00', to: '2026-12-08T00:00:00+03:00' },
  eventIds: ['3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c'],
  topics: ['economy', 'migration'],
  axisRanges: [
    { axis: 'economic', min: -0.5, max: 0.25 },
    { axis: 'government_alignment', min: -0 },
  ],
};

describe('filterFromSearchParams', () => {
  test('feedSearchParams then filterFromSearchParams gives back the same Filter', () => {
    fc.assert(
      fc.property(filterArb, (filter) => {
        const decoded = decode(feedSearchParams({ filter }));
        assert.ok(decoded.success);
        assert.deepEqual(decoded.data, withoutEmptyDateRange(filter));
      }),
    );
  });

  test('reads an empty dateRange back as no dateRange', () => {
    const decoded = decode(feedSearchParams({ filter: { countries: ['TR'], dateRange: {} } }));
    assert.deepEqual(decoded, { success: true, data: { countries: ['TR'] } });
  });

  test('round-trips a Turkish filter on every field, -0 included', () => {
    const decoded = decode(feedSearchParams({ filter: turkish, limit: 5, cursor: 'abc' }));
    assert.ok(decoded.success);
    assert.deepEqual(decoded.data, turkish);
    assert.ok(Object.is(decoded.data.axisRanges?.[1]?.min, -0));
  });

  test('reads no params as the empty filter', () => {
    assert.deepEqual(decode(new URLSearchParams()), { success: true, data: {} });
  });

  test('rejects malformed values with the param as the path', () => {
    const decoded = decode(
      new URLSearchParams({ countries: 'tr', 'axis.economic': '0x1,', 'axis.social': '0.5' }),
    );
    assert.ok(!decoded.success);
    const paths = decoded.error.issues.map((issue) => issue.path.join('.'));
    assert.deepEqual(paths.sort(), ['axis.economic', 'axis.social', 'countries.0']);
  });

  test('rejects bounds outside -1..1, min above max and from after to', () => {
    for (const query of [
      'axis.economic=2,',
      'axis.economic=0.5,-0.5',
      'from=2026-12-02T00:00:00Z&to=2026-12-01T00:00:00Z',
      'sourceIds=',
    ]) {
      assert.equal(decode(new URLSearchParams(query)).success, false, query);
    }
  });

  test('rejects an unknown axis among the query keys', () => {
    const decoded = decode(new URLSearchParams({ 'axis.ekonomik': '0,1' }));
    assert.ok(!decoded.success);
    assert.deepEqual(decoded.error.issues[0]?.path, ['axis.ekonomik']);
  });
});

describe('feed order in the query string', () => {
  const orderOf = (query: URLSearchParams) =>
    orderFromSearchParams({
      sort: query.get('sort') ?? undefined,
      balance: query.get('balance') ?? undefined,
    });

  test('the default order writes no params', () => {
    assert.equal(feedSearchParams({ order: {} }).toString(), '');
    assert.equal(feedSearchParams({ order: { sort: 'newest' } }).toString(), '');
  });

  test('a balanced order with a target round-trips next to the filter', () => {
    const order: FeedOrder = { sort: 'balanced', balance: [1, 2, 1] };
    const query = feedSearchParams({ filter: { languages: ['tr'] }, order });
    assert.equal(query.get('sort'), 'balanced');
    assert.equal(query.get('balance'), '1,2,1');
    assert.equal(query.get('languages'), 'tr');
    assert.deepEqual(orderOf(query).data, order);
  });

  test('rejects an unknown sort, a malformed or all-zero target, and balance without sort', () => {
    for (const params of [
      { sort: 'oldest' },
      { sort: 'balanced', balance: '1,,1' },
      { sort: 'balanced', balance: '0x1,1,1' },
      { sort: 'balanced', balance: '0,0,0' },
      { sort: 'balanced', balance: '1' },
      { sort: 'balanced', balance: '-1,1,1' },
      { balance: '1,1,1' },
      { 'balance.economic': '1,1,1' },
      { sort: 'balanced', 'balance.social': '1' },
      { sort: 'balanced', 'balance.social': '1,1,1,1,1,1' },
      { sort: 'balanced', 'balance.government_alignment': '0,0' },
      { sort: 'balanced', 'balance.economic': '1,x' },
    ]) {
      assert.equal(orderFromSearchParams(params).success, false, JSON.stringify(params));
    }
  });

  test('a per-axis target round-trips and overrides balance on its axis only', () => {
    const order: FeedOrder = {
      sort: 'balanced',
      balance: [1, 1, 1],
      axisBalance: { economic: [1, 2, 1], government_alignment: [2, 1] },
    };
    const query = feedSearchParams({ order });
    assert.equal(query.get('balance.economic'), '1,2,1');
    assert.equal(query.get('balance.government_alignment'), '2,1');
    assert.equal(query.has('balance.social'), false);
    const decoded = orderFromSearchParams(
      Object.fromEntries(query) as FeedOrderSearchParams,
      query.keys(),
    );
    assert.deepEqual(decoded.data, order);
    assert.deepEqual(balanceTargets(order), {
      economic: [1, 2, 1],
      social: [1, 1, 1],
      government_alignment: [2, 1],
    });
    assert.deepEqual(balanceTargets({ sort: 'balanced' }).social, DEFAULT_BALANCE_WEIGHTS);
  });

  test('rejects an unknown axis in balance.<axis> among the query keys', () => {
    const query = new URLSearchParams({ sort: 'balanced', 'balance.ekonomik': '1,1,1' });
    const decoded = orderFromSearchParams(
      Object.fromEntries(query) as FeedOrderSearchParams,
      query.keys(),
    );
    assert.ok(!decoded.success);
    assert.deepEqual(decoded.error.issues[0]?.path, ['balance.ekonomik']);
  });

  test('a balanced order gets its own cache key; the default keeps the filter key', () => {
    assert.deepEqual(feedQueryKey({}, { sort: 'newest' }), feedQueryKey({}));
    assert.notDeepEqual(feedQueryKey({}, { sort: 'balanced' }), feedQueryKey({}));
    assert.notDeepEqual(
      feedQueryKey({}, { sort: 'balanced', balance: [1, 2, 1] }),
      feedQueryKey({}, { sort: 'balanced', balance: [1, 1, 1] }),
    );
  });
});
