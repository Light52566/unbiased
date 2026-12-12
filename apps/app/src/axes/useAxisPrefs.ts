import { useQuery } from '@tanstack/react-query';
import { axesQueryKey } from '@unbiased/shared';
import { useEffect, useSyncExternalStore } from 'react';

import { api } from '@/api/client';
import { axisDocument } from '@/settings/documents';
import { pushSettings } from '@/settings/push';

import { DEFAULT_AXIS_PREFS, parseAxisPrefs, serializeAxisPrefs, type AxisPrefs } from './prefs';
import { readStoredAxes, writeStoredAxes } from './storage';

/**
 * Every bias axis with its localized texts (GET /axes). They rarely change.
 * `enabled: false` holds the request back until there is something to show them for.
 */
export function useAxes({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: axesQueryKey(),
    queryFn: ({ signal }) => api.getAxes({ signal }),
    staleTime: 24 * 60 * 60 * 1000,
    enabled,
  });
}

// One copy of the choice for the whole app, so settings and story cards always agree.
interface State {
  loaded: boolean;
  prefs: AxisPrefs;
}

let state: State = { loaded: false, prefs: DEFAULT_AXIS_PREFS };
let loading: Promise<void> | undefined;
const listeners = new Set<() => void>();

function set(next: State) {
  state = next;
  for (const listener of listeners) listener();
}

/** Read the saved choice once per app start. Later calls return the same promise. */
export function loadAxisPrefs(): Promise<void> {
  loading ??= readStoredAxes().then((text) => set({ loaded: true, prefs: parseAxisPrefs(text) }));
  return loading;
}

/** Apply a change and save it; a change made before loading applies on top of the saved one. */
export function updateAxisPrefs(change: (prefs: AxisPrefs) => AxisPrefs) {
  if (!state.loaded) {
    void loadAxisPrefs().then(() => updateAxisPrefs(change));
    return;
  }
  const before = state.prefs;
  const prefs = change(before);
  set({ loaded: true, prefs });
  void writeStoredAxes(serializeAxisPrefs(prefs));
  if (prefs === before) return;
  pushSettings({ axes: axisDocument(prefs) }, () => {
    const again = change(state.prefs);
    replaceAxisPrefs(again);
    return { axes: axisDocument(again) };
  });
}

/** The current choice, outside React. */
export const getAxisPrefs = () => state.prefs;

/** Take the account's copy: keep it on the device too, without sending it back. */
export function replaceAxisPrefs(prefs: AxisPrefs) {
  set({ loaded: true, prefs });
  void writeStoredAxes(serializeAxisPrefs(prefs));
}

/** Forget the in-memory copy, as if the app restarted. For tests. */
export function resetAxisPrefsMemory() {
  loading = undefined;
  state = { loaded: false, prefs: DEFAULT_AXIS_PREFS };
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const getSnapshot = () => state;

/** The saved axis choice; `loaded` is false until it has been read from the device. */
export function useAxisPrefs(): State {
  const current = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => {
    void loadAxisPrefs();
  }, []);
  return current;
}
