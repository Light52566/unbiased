// UI strings live in one JSON file per language. The app starts in the device
// language when we ship it and falls back to English otherwise. To add a
// language, see "Adding a language" in apps/app/README.md.
import { getLocales } from 'expo-localization';
import i18n from 'i18next';
import { useEffect } from 'react';
import { initReactI18next } from 'react-i18next';
import { Platform } from 'react-native';

import { resources } from './resources';

export { resources, type Strings } from './resources';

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

// On web every page is rendered on the server first, and the server cannot see the
// reader's language, so it renders English. If the browser then rendered its first pass
// in the detected language, React would see different text while hydrating (minified
// error #418) and flash English. So web starts in English like the server, and
// `useDeviceLocale` switches to the detected language after hydration. Native has no
// server render and starts in the device language straight away.
const startsInFallback = Platform.OS === 'web';
let deviceLocaleApplied = !startsInFallback;

void i18n.use(initReactI18next).init({
  resources: Object.fromEntries(
    Object.entries(resources).map(([code, translation]) => [code, { translation }]),
  ),
  lng: startsInFallback ? fallbackLocale : detectLocale(),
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

/**
 * Switches to the device language once the first render has been committed (web only;
 * see `startsInFallback`). Runs once per app start, so a language picked in settings
 * afterwards is never overridden.
 */
export function useDeviceLocale(): void {
  useEffect(() => {
    if (deviceLocaleApplied) return;
    deviceLocaleApplied = true;
    const locale = detectLocale();
    if (locale !== i18n.language) void i18n.changeLanguage(locale);
  }, []);
}

export { i18n };
