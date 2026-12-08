import { FilterSchema, type Filter } from '@unbiased/shared';

/** The feed filter before the reader picks anything: no constraints, matches every article. */
export const DEFAULT_FILTER: Filter = FilterSchema.parse({});

/** True when `value` is a Filter the API will accept (same shared schema on both sides). */
export const isValidFilter = (value: unknown): value is Filter =>
  FilterSchema.safeParse(value).success;
