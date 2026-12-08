import { useEffect, useSyncExternalStore } from 'react';

import { DEFAULT_PREFS, parsePrefs, serializePrefs, type SourcePrefs } from './prefs';
import { readStored, writeStored } from './storage';

// One copy of the choice for the whole app, so the feed and the picker always agree.
interface State {
  loaded: boolean;
  prefs: SourcePrefs;
}

let state: State = { loaded: false, prefs: DEFAULT_PREFS };
let loading: Promise<void> | undefined;
const listeners = new Set<() => void>();

function set(next: State) {
  state = next;
  for (const listener of listeners) listener();
}

/** Read the saved choice once per app start. Later calls return the same promise. */
export function loadSourcePrefs(): Promise<void> {
  loading ??= readStored().then((text) => set({ loaded: true, prefs: parsePrefs(text) }));
  return loading;
}

/**
 * Apply a change and save it. A change made before the saved choice has loaded waits for
 * it and applies on top, so it never overwrites what was on disk.
 */
export function updateSourcePrefs(change: (prefs: SourcePrefs) => SourcePrefs) {
  if (!state.loaded) {
    void loadSourcePrefs().then(() => updateSourcePrefs(change));
    return;
  }
  const prefs = change(state.prefs);
  set({ loaded: true, prefs });
  void writeStored(serializePrefs(prefs));
}

/** Forget the in-memory copy, as if the app restarted. For tests. */
export function resetSourcePrefsMemory() {
  loading = undefined;
  state = { loaded: false, prefs: DEFAULT_PREFS };
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const getSnapshot = () => state;

/** The saved source choice; `loaded` is false until it has been read from the device. */
export function useSourcePrefs(): State {
  const current = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => {
    void loadSourcePrefs();
  }, []);
  return current;
}
