import { AXIS_IDS, type AxisId } from '@unbiased/shared';
import { z } from 'zod';

/** How feed cards show bias: a meter per axis, or one line of tags. */
export type BiasDisplay = 'meters' | 'tags';

/**
 * The reader's axis choice, kept as the axes they switched off, so an axis added later
 * shows up by default. Ids this app version does not know are kept, so an older app
 * never drops a newer one's choice when it writes.
 */
export interface AxisPrefs {
  hidden: string[];
  /** Absent means meters. */
  display?: BiasDisplay;
}

export const DEFAULT_AXIS_PREFS: AxisPrefs = { hidden: [] };

const StoredSchema = z.object({
  version: z.literal(1),
  hidden: z.array(z.string()),
  // A value from a newer app falls back to meters rather than dropping the whole choice.
  display: z.enum(['meters', 'tags']).optional().catch(undefined),
});

/** Stored text back into prefs. Missing or damaged data shows every axis. */
export function parseAxisPrefs(text: string | null): AxisPrefs {
  if (!text) return DEFAULT_AXIS_PREFS;
  try {
    const parsed = StoredSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return DEFAULT_AXIS_PREFS;
    const { hidden, display } = parsed.data;
    return display === 'tags' ? { hidden, display } : { hidden };
  } catch {
    return DEFAULT_AXIS_PREFS;
  }
}

/** Meters are the default and are left out, so the file stays as before for most readers. */
export function serializeAxisPrefs(prefs: AxisPrefs): string {
  return JSON.stringify(
    prefs.display === 'tags'
      ? { version: 1, hidden: prefs.hidden, display: 'tags' }
      : { version: 1, hidden: prefs.hidden },
  );
}

/** How feed cards show bias. */
export function biasDisplay(prefs: AxisPrefs): BiasDisplay {
  return prefs.display ?? 'meters';
}

/** Prefs with a new display, keeping the axis choice. */
export function withBiasDisplay(prefs: AxisPrefs, display: BiasDisplay): AxisPrefs {
  if (biasDisplay(prefs) === display) return prefs;
  return display === 'tags' ? { ...prefs, display } : { hidden: prefs.hidden };
}

/** The axes story cards show, in the order of AXIS_IDS. */
export function selectedAxes(prefs: AxisPrefs): AxisId[] {
  return AXIS_IDS.filter((id) => !prefs.hidden.includes(id));
}

/** Prefs for a new selection, keeping hidden ids this version does not know. */
export function withSelectedAxes(prefs: AxisPrefs, selected: readonly AxisId[]): AxisPrefs {
  const known: readonly string[] = AXIS_IDS;
  const unknown = prefs.hidden.filter((id) => !known.includes(id));
  const hidden = [...AXIS_IDS.filter((id) => !selected.includes(id)), ...unknown];
  return prefs.display ? { hidden, display: prefs.display } : { hidden };
}
