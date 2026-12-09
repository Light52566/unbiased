import { AXIS_IDS, type AxisId } from '@unbiased/shared';
import { z } from 'zod';

/**
 * The reader's axis choice, kept as the axes they switched off, so an axis added later
 * shows up by default. Ids this app version does not know are kept, so an older app
 * never drops a newer one's choice when it writes.
 */
export interface AxisPrefs {
  hidden: string[];
}

export const DEFAULT_AXIS_PREFS: AxisPrefs = { hidden: [] };

const StoredSchema = z.object({ version: z.literal(1), hidden: z.array(z.string()) });

/** Stored text back into prefs. Missing or damaged data shows every axis. */
export function parseAxisPrefs(text: string | null): AxisPrefs {
  if (!text) return DEFAULT_AXIS_PREFS;
  try {
    const parsed = StoredSchema.safeParse(JSON.parse(text));
    return parsed.success ? { hidden: parsed.data.hidden } : DEFAULT_AXIS_PREFS;
  } catch {
    return DEFAULT_AXIS_PREFS;
  }
}

export function serializeAxisPrefs(prefs: AxisPrefs): string {
  return JSON.stringify({ version: 1, hidden: prefs.hidden });
}

/** The axes story cards show, in the order of AXIS_IDS. */
export function selectedAxes(prefs: AxisPrefs): AxisId[] {
  return AXIS_IDS.filter((id) => !prefs.hidden.includes(id));
}

/** Prefs for a new selection, keeping hidden ids this version does not know. */
export function withSelectedAxes(prefs: AxisPrefs, selected: readonly AxisId[]): AxisPrefs {
  const known: readonly string[] = AXIS_IDS;
  const unknown = prefs.hidden.filter((id) => !known.includes(id));
  return { hidden: [...AXIS_IDS.filter((id) => !selected.includes(id)), ...unknown] };
}
