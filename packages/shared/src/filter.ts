import { z } from 'zod';

import { AxisIdSchema, AxisValueSchema } from './axis.ts';
import { CountryCodeSchema, LanguageTagSchema, TimestampSchema } from './common.ts';

/** Time window. Either end may be left open. */
export const DateRangeSchema = z
  .strictObject({
    from: TimestampSchema.optional(),
    to: TimestampSchema.optional(),
  })
  .refine(
    (range) =>
      range.from === undefined ||
      range.to === undefined ||
      Date.parse(range.from) <= Date.parse(range.to),
    { message: '"from" must not be after "to"', path: ['to'] },
  );
export type DateRange = z.infer<typeof DateRangeSchema>;

/** Keep articles whose score on `axis` lies in [min, max]. Either bound may be left open. */
export const AxisRangeSchema = z
  .strictObject({
    axis: AxisIdSchema,
    min: AxisValueSchema.optional(),
    max: AxisValueSchema.optional(),
  })
  .refine((range) => range.min === undefined || range.max === undefined || range.min <= range.max, {
    message: '"min" must not be greater than "max"',
    path: ['max'],
  });
export type AxisRange = z.infer<typeof AxisRangeSchema>;

/**
 * The one filter shape shared by feed, search and saved feeds.
 * Every field is optional; an empty object matches everything.
 * Unknown keys are rejected so typos fail loudly instead of silently matching everything.
 */
export const FilterSchema = z.strictObject({
  sourceIds: z.array(z.uuid()).optional(),
  countries: z.array(CountryCodeSchema).optional(),
  languages: z.array(LanguageTagSchema).optional(),
  dateRange: DateRangeSchema.optional(),
  axisRanges: z
    .array(AxisRangeSchema)
    .refine((ranges) => new Set(ranges.map((r) => r.axis)).size === ranges.length, {
      message: 'Each axis may appear at most once',
    })
    .optional(),
});
export type Filter = z.infer<typeof FilterSchema>;

/** Parse untrusted input into a Filter. Throws a ZodError when invalid. */
export const parseFilter = (input: unknown): Filter => FilterSchema.parse(input);
