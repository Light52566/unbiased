import { describe, expect, it } from 'vitest';
import { readFilter } from '../src/filter.js';

describe('readFilter (shared FilterSchema)', () => {
  it('accepts a valid filter', () => {
    expect(readFilter({ countries: ['TR'], languages: ['tr'] })).toEqual({
      countries: ['TR'],
      languages: ['tr'],
    });
  });

  it('rejects unknown keys and empty lists', () => {
    expect(readFilter({ country: ['TR'] })).toBeNull();
    expect(readFilter({ countries: [] })).toBeNull();
  });
});
