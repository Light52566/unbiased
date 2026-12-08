import { firstParam } from '@/story/params';

describe('firstParam', () => {
  it('keeps a single value', () => {
    expect(firstParam('abc')).toBe('abc');
  });

  it('takes the first value of a repeated param', () => {
    expect(firstParam(['abc', 'def'])).toBe('abc');
  });

  it('keeps non-ASCII ids as they are', () => {
    expect(firstParam(['haber-çğıöşü', 'x'])).toBe('haber-çğıöşü');
  });

  it.each([undefined, '', '   ', [], ['', 'abc']])('treats %j as missing', (value) => {
    expect(firstParam(value)).toBeUndefined();
  });
});
