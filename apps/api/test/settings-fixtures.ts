import {
  SETTINGS_KINDS,
  type SettingsKind,
  type UserSettings,
  type UserSettingsInput,
} from '@unbiased/shared';

import {
  EMPTY_SETTINGS,
  givenKinds,
  SettingsConflictError,
  staleKinds,
  type SettingsStore,
} from '../src/settings/store.js';

/** In-memory SettingsStore with the same rules as the Postgres one. */
export function memorySettingsStore(): SettingsStore {
  const rows = new Map<string, UserSettings>();
  let last = 0;
  const get = async (userId: string) => structuredClone(rows.get(userId) ?? EMPTY_SETTINGS);
  return {
    get,
    async put(userId, input: UserSettingsInput, mode, ifUpdatedAt) {
      const settings = await get(userId);
      const stored = Object.fromEntries(
        SETTINGS_KINDS.map((kind) => [kind, settings[kind]?.updatedAt ?? null]),
      );
      if (staleKinds(stored, ifUpdatedAt).length > 0) throw new SettingsConflictError(settings);
      // Strictly increasing, so two writes in one millisecond still differ.
      last = Math.max(Date.now(), last + 1);
      const updatedAt = new Date(last).toISOString();
      for (const kind of givenKinds(input)) {
        if (mode === 'ifAbsent' && settings[kind]) continue;
        (settings as Record<SettingsKind, unknown>)[kind] = { data: input[kind], updatedAt };
      }
      rows.set(userId, settings);
      return structuredClone(settings);
    },
  };
}

/** A Turkish reader's settings, as the app stores them on the device. */
export const turkishSettings = {
  sources: {
    version: 2,
    active: 'main',
    lists: [
      { id: 'main', off: ['0b6a1c3e-2f4d-4e5a-8b7c-9d0e1f2a3b4c'], on: [] },
      { id: 'lq3k-ab12cd34', name: 'Ekonomi', off: [], on: [] },
    ],
    custom: [
      {
        id: '5e1f2a3b-4c5d-4e6f-8a7b-8c9d0e1f2a3b',
        name: 'Yerel Haber',
        url: 'https://yerelhaber.example/',
        country: 'TR',
        language: 'tr',
        ownership: null,
        isCurated: false,
      },
    ],
    region: 'TR',
  },
  axes: { version: 1, hidden: ['government_alignment'] },
  savedFeeds: {
    version: 1,
    feeds: [
      {
        id: 'lq3k-ef56gh78',
        name: 'Gündem',
        filter: { countries: ['TR'], languages: ['tr'] },
        sort: 'balanced',
        balance: [1, 1, 1],
      },
    ],
  },
} satisfies UserSettingsInput;
