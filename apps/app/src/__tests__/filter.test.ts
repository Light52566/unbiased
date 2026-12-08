import { DEFAULT_FILTER, isValidFilter } from '@/feed/filter';

describe('feed filter (shared FilterSchema)', () => {
  it('defaults to an empty filter that the shared schema accepts', () => {
    expect(DEFAULT_FILTER).toEqual({});
    expect(isValidFilter(DEFAULT_FILTER)).toBe(true);
  });

  it('rejects filters the API would reject', () => {
    expect(isValidFilter({ countries: ['TR'], languages: ['tr'] })).toBe(true);
    expect(isValidFilter({ countries: [] })).toBe(false);
    expect(isValidFilter({ country: ['TR'] })).toBe(false);
  });
});
