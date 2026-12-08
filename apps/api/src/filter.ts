import { FilterSchema, type Filter } from '@unbiased/shared';

export { FilterSchema, type Filter };

/**
 * Parse an untrusted request payload into a Filter using the shared schema,
 * so the API and the app validate filters the same way.
 * Returns `null` when the payload is not a valid Filter.
 */
export function readFilter(input: unknown): Filter | null {
  const result = FilterSchema.safeParse(input);
  return result.success ? result.data : null;
}
