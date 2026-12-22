// Property tests: every Filter the shared schema accepts renders to well-formed SQL in which
// all filter values are bound parameters. filter-sql.db.test.ts runs the same filters on Postgres.
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';

import { connect } from '../src/db.js';
import { feedConditions, realBound, type FeedCursor, type FeedFilter } from '../src/feed.js';
import { filterArb } from '@unbiased/shared/testing';
import { cursorArb } from './cursor-arbitrary.js';

// Builds SQL text only; this pool never connects.
const sql = connect('postgres://nobody@127.0.0.1:1/none')!;
afterAll(async () => {
  await sql.end({ timeout: 0 });
});

const render = (filter: FeedFilter, cursor?: FeedCursor) => {
  const query = sql`select a.id from articles a
    where ${sql` and `.join([sql`true`, ...feedConditions(sql, filter, cursor)])}`;
  return { text: query.text, parameters: query.parameters as unknown[] };
};

/** Text with string literals removed; throws when a literal is unterminated. */
const withoutLiterals = (text: string) => {
  const stripped = text.replace(/'(?:[^']|'')*'/g, "''");
  if (stripped.replace(/''/g, '').includes("'")) throw new Error('unterminated literal');
  return stripped;
};

describe('Filter-to-SQL (property)', () => {
  it('numbers placeholders $1..$n, one per parameter, each used', () => {
    fc.assert(
      fc.property(filterArb, fc.option(cursorArb, { nil: undefined }), (filter, cursor) => {
        const { text, parameters } = render(filter, cursor);
        const used = new Set([...text.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
        expect([...used].sort((a, b) => a - b)).toEqual(parameters.map((_, i) => i + 1));
      }),
    );
  });

  it('keeps every filter value out of the SQL text (text depends only on the shape)', () => {
    // Same keys, list lengths, axes and open/closed bounds, but every value replaced.
    const ID = '00000000-0000-4000-8000-000000000000';
    const AT = '2000-01-01T00:00:00Z';
    const reshape = (f: FeedFilter): FeedFilter => ({
      ...(f.sourceIds && { sourceIds: f.sourceIds.map(() => ID) }),
      ...(f.countries && { countries: f.countries.map(() => 'ZZ') }),
      ...(f.languages && { languages: f.languages.map(() => 'xx') }),
      ...(f.dateRange && {
        dateRange: {
          ...(f.dateRange.from && { from: AT }),
          ...(f.dateRange.to && { to: AT }),
        },
      }),
      ...(f.eventIds && { eventIds: f.eventIds.map(() => ID) }),
      ...(f.topics && { topics: f.topics.map(() => 'zz') }),
      ...(f.axisRanges && {
        axisRanges: f.axisRanges.map((r) => ({
          axis: r.axis,
          ...(r.min !== undefined && { min: 0 }),
          ...(r.max !== undefined && { max: 0 }),
        })),
      }),
    });
    fc.assert(
      fc.property(filterArb, (filter) => {
        const { text, parameters } = render(filter);
        const shape = render(reshape(filter));
        // Axis ids are bound too, so differing axes would also show up only in parameters.
        expect(text).toBe(shape.text);
        expect(parameters).toHaveLength(shape.parameters.length);
      }),
    );
  });

  it('balances parentheses and quotes, with one subquery per list of events or topics and axis range', () => {
    fc.assert(
      fc.property(filterArb, (filter) => {
        const text = withoutLiterals(render(filter).text);
        let depth = 0;
        for (const ch of text) {
          if (ch === '(') depth += 1;
          if (ch === ')') depth -= 1;
          expect(depth).toBeGreaterThanOrEqual(0);
        }
        expect(depth).toBe(0);
        const subqueries =
          (filter.eventIds ? 1 : 0) + (filter.topics ? 1 : 0) + (filter.axisRanges?.length ?? 0);
        expect(text.match(/\bexists \(/g)?.length ?? 0).toBe(subqueries);
      }),
    );
  });

  it('casts axis bounds to real and binds the axis id', () => {
    const { text, parameters } = render({
      axisRanges: [{ axis: 'government_alignment', min: -0.25, max: 0.1 }],
    });
    expect(text).toMatch(/axis_id = \$1/);
    expect(text).toMatch(/b\.value >= \$2::real and b\.value <= \$3::real/);
    expect(text).toMatch(/scorer_version like 'blend@%'/);
    expect(parameters).toEqual(['government_alignment', -0.25, Math.fround(0.1)]);
  });
});

describe('Filter-to-SQL topics', () => {
  it('binds the whole topic list as one text array, ANDed with the other fields', () => {
    const { text, parameters } = render({ languages: ['tr'], topics: ['economy', 'migration'] });
    expect(text).toMatch(/a\.language = any\(\$1::text\[\]\) and exists \(/);
    expect(text).toMatch(/t\.article_id = a\.id and t\.topic_id = any\(\$2::text\[\]\)/);
    expect(parameters).toEqual([['tr'], ['economy', 'migration']]);
  });
});

describe('realBound', () => {
  it('rounds to float4 and maps underflow to 0', () => {
    expect(realBound(0.1)).toBe(Math.fround(0.1));
    expect(realBound(-1)).toBe(-1);
    expect(realBound(-5e-324)).toBe(0);
    expect(realBound(1e-40)).toBe(0);
    expect(realBound(2e-38)).toBe(Math.fround(2e-38));
  });
});
