import { z } from 'zod';

import { AxisIdSchema, AxisValueSchema } from './axis.ts';
import { CountryCodeSchema, LanguageTagSchema, TimestampSchema } from './common.ts';
import { TopicIdSchema } from './topic.ts';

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

/**
 * Keep articles whose score on `axis` lies in [min, max]. Either bound may be left open.
 * The score is the article's latest blend on that axis; an article with no blend on the
 * axis does not match, even when both bounds are open.
 */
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

const EMPTY_LIST_MESSAGE = 'List must not be empty; omit the field to apply no constraint';

/**
 * A list field of a Filter. If present it must hold at least one item.
 * `countries: []` could mean "match nothing" (an empty IN-list) or "match everything"
 * (no constraint), so it is rejected instead of guessed. Omit the field for "no constraint".
 */
const nonEmptyList = <T extends z.ZodType>(item: T) =>
  z.array(item).min(1, { message: EMPTY_LIST_MESSAGE });

/**
 * The one filter shape shared by feed, search and saved feeds.
 *
 * Semantics (the Filter-to-SQL builder must follow these):
 * - Every field is optional. An omitted field applies no constraint, so `{}` matches everything.
 * - Fields combine with AND.
 * - `sourceIds`, `countries` and `languages` are each an OR over their values
 *   (the article's value must be one of the list).
 * - `eventIds` is an OR too: the article must belong to at least one of the events.
 * - `topics` is an OR too: the article must be tagged with at least one of the topics.
 * - `axisRanges` combine with AND (the article must fall inside every listed range).
 * - Lists are never empty: an empty list is rejected rather than read as "nothing" or
 *   "everything". Clients that end up with no selected values must omit the field.
 *   The builder may therefore assume every list it sees has at least one item.
 * - Unknown keys are rejected so typos fail loudly instead of silently matching everything.
 */
export const FilterSchema = z.strictObject({
  sourceIds: nonEmptyList(z.uuid()).optional(),
  countries: nonEmptyList(CountryCodeSchema).optional(),
  languages: nonEmptyList(LanguageTagSchema).optional(),
  dateRange: DateRangeSchema.optional(),
  eventIds: nonEmptyList(z.uuid()).optional(),
  topics: nonEmptyList(TopicIdSchema).optional(),
  axisRanges: nonEmptyList(AxisRangeSchema)
    .refine((ranges) => new Set(ranges.map((r) => r.axis)).size === ranges.length, {
      message: 'Each axis may appear at most once',
    })
    .optional(),
});
export type Filter = z.infer<typeof FilterSchema>;

/** Parse untrusted input into a Filter. Throws a ZodError when invalid. */
export const parseFilter = (input: unknown): Filter => FilterSchema.parse(input);
