import type { SavedFeed } from '@unbiased/shared';
import { useEffect, useSyncExternalStore } from 'react';

import { parseSavedFeeds, serializeSavedFeeds } from './feeds';
import { readStoredFeeds, writeStoredFeeds } from './storage';

// One copy of the list for the whole app, so the feed screen and the Saved tab always agree.
interface State {
  loaded: boolean;
  feeds: SavedFeed[];
}

let state: State = { loaded: false, feeds: [] };
let loading: Promise<void> | undefined;
const listeners = new Set<() => void>();

function set(next: State) {
  state = next;
  for (const listener of listeners) listener();
}

/** Read the saved feeds once per app start. Later calls return the same promise. */
export function loadSavedFeeds(): Promise<void> {
  loading ??= readStoredFeeds().then((text) => set({ loaded: true, feeds: parseSavedFeeds(text) }));
  return loading;
}

/** Apply a change and save it; a change made before loading applies on top of the saved list. */
export function updateSavedFeeds(change: (feeds: SavedFeed[]) => SavedFeed[]) {
  if (!state.loaded) {
    void loadSavedFeeds().then(() => updateSavedFeeds(change));
    return;
  }
  const feeds = change(state.feeds);
  set({ loaded: true, feeds });
  void writeStoredFeeds(serializeSavedFeeds(feeds));
}

/** Forget the in-memory copy, as if the app restarted. For tests. */
export function resetSavedFeedsMemory() {
  loading = undefined;
  state = { loaded: false, feeds: [] };
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const getSnapshot = () => state;

/** The saved feeds; `loaded` is false until they have been read from the device. */
export function useSavedFeeds(): State {
  const current = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => {
    void loadSavedFeeds();
  }, []);
  return current;
}
