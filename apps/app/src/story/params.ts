/**
 * A route param as a single string. Expo Router gives an array when the URL repeats
 * the param (e.g. `/story/1?id=2`); we take the first value. Missing, empty or
 * whitespace-only is `undefined`.
 */
export function firstParam(value: string | string[] | undefined): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return first?.trim() ? first : undefined;
}
