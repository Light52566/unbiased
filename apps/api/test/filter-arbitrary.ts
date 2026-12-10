// fast-check arbitraries for Filter-to-SQL property tests: raw filter payloads drawn from
// every field's valid domain, then parsed by the shared FilterSchema like a request would be.
import fc from 'fast-check';
import { AXIS_IDS, FilterSchema, type Filter } from '@unbiased/shared';

import type { FeedCursor } from '../src/feed.js';

const timestamp = fc
  .date({ min: new Date('1990-01-01T00:00:00Z'), max: new Date('2035-12-31T23:59:59Z') })
  .filter((d) => !Number.isNaN(d.getTime()))
  .map((d) => d.toISOString());

const sortedPair = <T>(a: T, b: T, le: (x: T, y: T) => boolean): [T, T] =>
  le(a, b) ? [a, b] : [b, a];

const list = <T>(item: fc.Arbitrary<T>) => fc.array(item, { minLength: 1, maxLength: 4 });

const dateRange = fc
  .tuple(timestamp, timestamp, fc.boolean(), fc.boolean())
  .map(([a, b, hasFrom, hasTo]) => {
    const [from, to] = sortedPair(a, b, (x, y) => Date.parse(x) <= Date.parse(y));
    return { ...(hasFrom ? { from } : {}), ...(hasTo ? { to } : {}) };
  });

const axisValue = fc.double({ min: -1, max: 1, noNaN: true });

const axisRanges = fc.subarray([...AXIS_IDS], { minLength: 1 }).chain((axes) =>
  fc.tuple(
    ...axes.map((axis) =>
      fc.tuple(axisValue, axisValue, fc.boolean(), fc.boolean()).map(([a, b, hasMin, hasMax]) => {
        const [min, max] = sortedPair(a, b, (x, y) => x <= y);
        return { axis, ...(hasMin ? { min } : {}), ...(hasMax ? { max } : {}) };
      }),
    ),
  ),
);

/** Any Filter the shared schema accepts, including `{}`. */
export const filterArb: fc.Arbitrary<Filter> = fc
  .record(
    {
      sourceIds: list(fc.uuid({ version: 4 })),
      countries: list(fc.constantFrom('US', 'TR', 'DE', 'FR', 'GR')),
      languages: list(fc.constantFrom('en', 'tr', 'de', 'pt-BR', 'zh-Hant-TW', 'es-419')),
      dateRange,
      eventIds: list(fc.uuid({ version: 4 })),
      axisRanges,
    },
    { requiredKeys: [] },
  )
  .map((raw) => FilterSchema.parse(raw));

/** A cursor as the API issues them (UTC, microseconds). */
export const cursorArb: fc.Arbitrary<FeedCursor> = fc
  .record({ at: timestamp, us: fc.integer({ min: 0, max: 999 }), id: fc.uuid({ version: 4 }) })
  .map(({ at, us, id }) => ({
    publishedAt: at.replace('Z', `${String(us).padStart(3, '0')}Z`),
    id,
  }));
