// Minimal string lookup so no UI text is hard-coded. Locale detection and a
// language switch arrive with the i18n issue; until then the app uses English.
import en from './en.json';
import tr from './tr.json';

export type Strings = typeof en;
export type Locale = 'en' | 'tr';

export const resources: Record<Locale, Strings> = { en, tr };

export function strings(locale: Locale = 'en'): Strings {
  return resources[locale];
}
