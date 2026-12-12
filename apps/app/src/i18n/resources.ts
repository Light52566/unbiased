// The UI strings of every language, without starting i18next, so plain modules (like
// source prefs) can read them. To add a language, see "Adding a language" in
// apps/app/README.md.
import en from './en.json';
import tr from './tr.json';

export type Strings = typeof en;

// Typed against en.json: a new language must define every key or tsc fails.
export const resources = { en, tr } satisfies Record<string, Strings>;
