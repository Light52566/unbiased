// Test-only fast-check arbitraries, imported as `@unbiased/shared/testing`.
// Not part of the production build: tsconfig.build.json excludes this file and index.ts
// does not import it, so `dist/` never contains it.
import * as fc from 'fast-check';

import { AXIS_IDS } from './axis.ts';
import { FilterSchema, type Filter } from './filter.ts';

/** An ISO-8601 UTC timestamp between 1990 and 2035. */
export const timestampArb: fc.Arbitrary<string> = fc
  .date({ min: new Date('1990-01-01T00:00:00Z'), max: new Date('2035-12-31T23:59:59Z') })
  .filter((d) => !Number.isNaN(d.getTime()))
  .map((d) => d.toISOString());

const sortedPair = <T>(a: T, b: T, le: (x: T, y: T) => boolean): [T, T] =>
  le(a, b) ? [a, b] : [b, a];

const list = <T>(item: fc.Arbitrary<T>) => fc.array(item, { minLength: 1, maxLength: 4 });

const dateRange = fc
  .tuple(timestampArb, timestampArb, fc.boolean(), fc.boolean())
  .map(([a, b, hasFrom, hasTo]) => {
    const [from, to] = sortedPair(a, b, (x, y) => Date.parse(x) <= Date.parse(y));
    return { ...(hasFrom ? { from } : {}), ...(hasTo ? { to } : {}) };
  });

/** Topic ids from the seed list plus arbitrary valid slugs. */
const topicId = fc.oneof(
  fc.constantFrom('economy', 'elections', 'climate-energy', 'migration', 'health'),
  fc.stringMatching(/^[a-z0-9]{1,12}(-[a-z0-9]{1,12}){0,3}$/),
);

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

/**
 * Any Filter the shared schema accepts, including `{}` and `dateRange: {}`: raw payloads
 * drawn from every field's valid domain, then parsed by FilterSchema like a request would be.
 */
export const filterArb: fc.Arbitrary<Filter> = fc
  .record(
    {
      sourceIds: list(fc.uuid({ version: 4 })),
      countries: list(fc.constantFrom('US', 'TR', 'DE', 'FR', 'GR')),
      languages: list(fc.constantFrom('en', 'tr', 'de', 'pt-BR', 'zh-Hant-TW', 'es-419')),
      dateRange,
      eventIds: list(fc.uuid({ version: 4 })),
      topics: list(topicId),
      axisRanges,
    },
    { requiredKeys: [] },
  )
  .map((raw) => FilterSchema.parse(raw));
