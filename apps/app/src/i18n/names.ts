// Country and language names for the UI. `Intl.DisplayNames` names any code, but Hermes
// (iOS and Android) does not ship it, so phones fall back to the tables in the i18n
// files, which cover the countries and languages we curate sources for (#727).
import { resources, type Strings } from './resources';

type NameKind = 'countries' | 'languages';

function tableName(kind: NameKind, code: string, locale: string): string | undefined {
  const base = locale.split('-')[0]!.toLowerCase();
  const strings: Strings = Object.hasOwn(resources, base)
    ? resources[base as keyof typeof resources]
    : resources.en;
  return (strings.names[kind] as Record<string, string | undefined>)[code];
}

function displayName(kind: NameKind, code: string, locale: string): string {
  if (typeof Intl.DisplayNames === 'function') {
    try {
      const type = kind === 'countries' ? 'region' : 'language';
      const name = new Intl.DisplayNames([locale], { type, fallback: 'none' }).of(code);
      if (name) return name;
    } catch {
      // An invalid code or locale: try the table.
    }
  }
  return tableName(kind, code, locale) ?? code;
}

/** "Türkiye" for `TR` in the UI language; the code itself if neither runtime nor table can name it. */
export const countryName = (code: string, locale: string): string =>
  displayName('countries', code.toUpperCase(), locale);

/** "Turkish" for `tr` in the UI language; the code itself if neither runtime nor table can name it. */
export const languageName = (code: string, locale: string): string =>
  displayName('languages', code.toLowerCase(), locale);
