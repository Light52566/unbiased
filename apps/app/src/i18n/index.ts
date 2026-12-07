// UI strings live in one JSON file per language. The app starts in the device
// language when we ship it and falls back to English otherwise. To add a
// language, see "Adding a language" in apps/app/README.md.
import { getLocales } from 'expo-localization';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';

import en from './en.json';
import tr from './tr.json';

export type Strings = typeof en;

// Typed against en.json: a new language must define every key or tsc fails.
export const resources = { en, tr } satisfies Record<string, Strings>;

export type Locale = keyof typeof resources;
export const fallbackLocale: Locale = 'en';
export const supportedLocales = Object.keys(resources) as Locale[];

export function isLocale(code: string | null | undefined): code is Locale {
  return code != null && Object.hasOwn(resources, code);
}

/** First device language we have strings for, else English. */
export function detectLocale(): Locale {
  for (const { languageCode } of getLocales()) {
    const code = languageCode?.toLowerCase();
    if (isLocale(code)) return code;
  }
  return fallbackLocale;
}

void i18n.use(initReactI18next).init({
  resources: Object.fromEntries(
    Object.entries(resources).map(([code, translation]) => [code, { translation }]),
  ),
  lng: detectLocale(),
  fallbackLng: fallbackLocale,
  supportedLngs: supportedLocales,
  initAsync: false,
  interpolation: { escapeValue: false }, // React already escapes.
  returnNull: false,
});

/** Switch the UI language at runtime (settings screen). */
export function setLocale(locale: Locale): Promise<unknown> {
  return i18n.changeLanguage(locale);
}

export { i18n };
