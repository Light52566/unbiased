import { z } from 'zod';

import { LocalizedTextSchema } from './common.ts';

/**
 * Bias axes. Every axis runs from -1 (negative pole) to +1 (positive pole).
 * - `economic`: left (-1) to right (+1)
 * - `social`: libertarian (-1) to authoritarian (+1)
 * - `government_alignment`: opposition (-1) to government-aligned (+1); works in any country
 */
export const AXIS_IDS = ['economic', 'social', 'government_alignment'] as const;

export const AxisIdSchema = z.enum(AXIS_IDS);
export type AxisId = z.infer<typeof AxisIdSchema>;

/** Lowest and highest value on any axis. */
export const AXIS_MIN = -1;
export const AXIS_MAX = 1;

/** A position on an axis, from -1 to 1 inclusive. */
export const AxisValueSchema = z.number().min(AXIS_MIN).max(AXIS_MAX);

export const AxisSchema = z.object({
  id: AxisIdSchema,
  name: LocalizedTextSchema,
  description: LocalizedTextSchema,
  /** Label for the -1 end, e.g. "Left", "Opposition". */
  negativePole: LocalizedTextSchema,
  /** Label for the +1 end, e.g. "Right", "Government-aligned". */
  positivePole: LocalizedTextSchema,
});
export type Axis = z.infer<typeof AxisSchema>;
