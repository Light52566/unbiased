import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { FilterSchema, parseFilter } from './index.ts';

const SOURCE_ID = '3f2b8c1e-5d4a-4c6b-9e7f-1a2b3c4d5e6f';

const rejects = (input: unknown) => assert.equal(FilterSchema.safeParse(input).success, false);

describe('Filter: empty', () => {
  test('an empty object is a valid filter that keeps no constraints', () => {
    assert.deepEqual(parseFilter({}), {});
  });

  test('omitted lists apply no constraint and parse to nothing', () => {
    const parsed = parseFilter({ dateRange: {} });
    assert.equal(parsed.sourceIds, undefined);
    assert.equal(parsed.countries, undefined);
    assert.equal(parsed.languages, undefined);
    assert.equal(parsed.axisRanges, undefined);
  });

  for (const field of [
    'sourceIds',
    'countries',
    'languages',
    'eventIds',
    'topics',
    'axisRanges',
  ] as const) {
    test(`an empty "${field}" list is rejected with a message that says to omit it`, () => {
      const result = FilterSchema.safeParse({ [field]: [] });
      assert.equal(result.success, false);
      const issue = result.error?.issues[0];
      assert.deepEqual(issue?.path, [field]);
      assert.match(issue?.message ?? '', /omit the field/);
    });
  }

  test('an empty list is rejected even next to valid fields', () => {
    rejects({ sourceIds: [SOURCE_ID], countries: [], languages: ['tr'] });
  });

  test('non-objects are rejected', () => {
    for (const input of [undefined, null, '', 'feed', 42, []]) rejects(input);
  });

  test('unknown keys are rejected so typos do not silently match everything', () => {
    rejects({ language: ['en'] });
    rejects({ dateRange: { since: '2026-12-01T00:00:00Z' } });
  });
});

describe('Filter: date ranges', () => {
  const from = '2026-12-01T00:00:00Z';
  const to = '2026-12-07T23:59:59+03:00';

  test('closed range', () => {
    assert.deepEqual(parseFilter({ dateRange: { from, to } }).dateRange, { from, to });
  });

  test('open end (only "from")', () => {
    assert.deepEqual(parseFilter({ dateRange: { from } }).dateRange, { from });
  });

  test('open start (only "to")', () => {
    assert.deepEqual(parseFilter({ dateRange: { to } }).dateRange, { to });
  });

  test('fully open range', () => {
    assert.deepEqual(parseFilter({ dateRange: {} }).dateRange, {});
  });

  test('a single instant (from equals to) is allowed', () => {
    assert.ok(parseFilter({ dateRange: { from, to: from } }));
  });

  test('"from" after "to" is rejected, comparing instants across offsets', () => {
    rejects({ dateRange: { from: to, to: from } });
    // 01:00+03:00 is 22:00Z the previous day, so this is reversed despite the string order.
    rejects({ dateRange: { from: '2026-12-01T00:00:00Z', to: '2026-12-01T01:00:00+03:00' } });
  });

  test('timestamps need a full ISO 8601 date-time with offset', () => {
    rejects({ dateRange: { from: '2026-12-01' } });
    rejects({ dateRange: { from: '2026-12-01T00:00:00' } });
    rejects({ dateRange: { from: 'yesterday' } });
    rejects({ dateRange: { from: null } });
  });
});

describe('Filter: axis ranges', () => {
  test('closed range inside -1..1', () => {
    const axisRanges = [{ axis: 'economic', min: -0.5, max: 0.25 }];
    assert.deepEqual(parseFilter({ axisRanges }).axisRanges, axisRanges);
  });

  test('bounds at the ends of the axis are allowed', () => {
    assert.ok(parseFilter({ axisRanges: [{ axis: 'social', min: -1, max: 1 }] }));
  });

  test('open bounds', () => {
    const axisRanges = [
      { axis: 'economic', min: 0 },
      { axis: 'social', max: 0 },
      { axis: 'government_alignment' },
    ];
    assert.deepEqual(parseFilter({ axisRanges }).axisRanges, axisRanges);
  });

  test('min equal to max is allowed', () => {
    assert.ok(parseFilter({ axisRanges: [{ axis: 'economic', min: 0.3, max: 0.3 }] }));
  });

  test('min greater than max is rejected', () => {
    rejects({ axisRanges: [{ axis: 'economic', min: 0.5, max: -0.5 }] });
  });

  test('bounds outside -1..1 are rejected', () => {
    rejects({ axisRanges: [{ axis: 'economic', min: -1.01 }] });
    rejects({ axisRanges: [{ axis: 'economic', max: 1.5 }] });
    rejects({ axisRanges: [{ axis: 'economic', min: Number.NaN }] });
    rejects({ axisRanges: [{ axis: 'economic', min: '0.5' }] });
  });

  test('unknown axes are rejected', () => {
    rejects({ axisRanges: [{ axis: 'populism', min: 0 }] });
    rejects({ axisRanges: [{ min: 0 }] });
  });

  test('the same axis twice is rejected', () => {
    rejects({
      axisRanges: [
        { axis: 'economic', min: -1, max: 0 },
        { axis: 'economic', min: 0, max: 1 },
      ],
    });
  });
});

describe('Filter: events', () => {
  test('accepts event ids', () => {
    assert.deepEqual(parseFilter({ eventIds: [SOURCE_ID] }).eventIds, [SOURCE_ID]);
  });

  test('rejects ids that are not UUIDs', () => {
    rejects({ eventIds: ['merkez-bankasi-faiz'] });
  });
});

describe('Filter: topics', () => {
  test('accepts language-neutral topic slugs', () => {
    const topics = ['economy', 'climate-energy', 'g20'];
    assert.deepEqual(parseFilter({ topics }).topics, topics);
  });

  test('rejects localized labels and malformed slugs', () => {
    // Readers see "Ekonomi" or "Göç"; the filter takes the id, never a label.
    rejects({ topics: ['Ekonomi'] });
    rejects({ topics: ['göç'] });
    rejects({ topics: ['climate energy'] });
    rejects({ topics: ['climate--energy'] });
    rejects({ topics: ['-economy'] });
    rejects({ topics: [''] });
    rejects({ topics: ['a'.repeat(65)] });
  });
});

describe('Filter: sources, countries and languages', () => {
  test('accepts valid values, including non-English languages', () => {
    const input = {
      sourceIds: [SOURCE_ID],
      countries: ['TR', 'US', 'DE'],
      languages: ['tr', 'en-US', 'pt-BR', 'zh-Hant-TW', 'es-419'],
    };
    assert.deepEqual(parseFilter(input), input);
  });

  test('a single value is the smallest list allowed', () => {
    const input = { sourceIds: [SOURCE_ID], countries: ['TR'], languages: ['tr'] };
    assert.deepEqual(parseFilter(input), input);
  });

  test('rejects malformed values', () => {
    rejects({ sourceIds: ['not-a-uuid'] });
    rejects({ countries: ['tr'] });
    rejects({ countries: ['TUR'] });
    rejects({ languages: ['Turkish'] });
    rejects({ languages: ['en_US'] });
    rejects({ languages: ['EN'] });
  });
});
