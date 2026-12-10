import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import fc from 'fast-check';

import {
  AXIS_IDS,
  feedSearchParams,
  filterFromSearchParams,
  FilterSchema,
  type FeedFilterSearchParams,
  type Filter,
} from './index.ts';

/** A query string the way a server or router sees it: one string per key. */
const decode = (query: URLSearchParams) =>
  filterFromSearchParams(Object.fromEntries(query) as FeedFilterSearchParams, query.keys());

const timestamp = fc
  .date({ min: new Date('1990-01-01T00:00:00Z'), max: new Date('2035-12-31T23:59:59Z') })
  .filter((d) => !Number.isNaN(d.getTime()))
  .map((d) => d.toISOString());

const list = <T>(item: fc.Arbitrary<T>) => fc.array(item, { minLength: 1, maxLength: 4 });

const ordered = (a: number, b: number) => (a <= b ? [a, b] : [b, a]);

const axisValue = fc.double({ min: -1, max: 1, noNaN: true });

/** Any Filter the shared schema accepts. `dateRange: {}` is left out: see the test below. */
const filterArb: fc.Arbitrary<Filter> = fc
  .record(
    {
      sourceIds: list(fc.uuid({ version: 4 })),
      countries: list(fc.constantFrom('US', 'TR', 'DE', 'FR', 'GR')),
      languages: list(fc.constantFrom('en', 'tr', 'de', 'pt-BR', 'zh-Hant-TW', 'es-419')),
      dateRange: fc
        .tuple(timestamp, timestamp, fc.constantFrom('from', 'to', 'both'))
        .map(([a, b, ends]) => {
          const [from, to] = ordered(Date.parse(a), Date.parse(b)).map((t) =>
            new Date(t).toISOString(),
          );
          return { ...(ends !== 'to' ? { from } : {}), ...(ends !== 'from' ? { to } : {}) };
        }),
      eventIds: list(fc.uuid({ version: 4 })),
      axisRanges: fc.subarray([...AXIS_IDS], { minLength: 1 }).chain((axes) =>
        fc.tuple(
          ...axes.map((axis) =>
            fc
              .tuple(axisValue, axisValue, fc.boolean(), fc.boolean())
              .map(([a, b, hasMin, hasMax]) => {
                const [min, max] = ordered(a, b);
                return { axis, ...(hasMin ? { min } : {}), ...(hasMax ? { max } : {}) };
              }),
          ),
        ),
      ),
    },
    { requiredKeys: [] },
  )
  .map((raw) => FilterSchema.parse(raw));

// A Turkish-language feed, filtered on every field.
const turkish: Filter = {
  sourceIds: ['0b6f0d6e-1c1a-4a57-9a4e-6f4f0f0d2a10'],
  countries: ['TR'],
  languages: ['tr'],
  dateRange: { from: '2026-12-01T00:00:00+03:00', to: '2026-12-08T00:00:00+03:00' },
  eventIds: ['3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c'],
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
        assert.deepEqual(decoded.data, filter);
      }),
    );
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
