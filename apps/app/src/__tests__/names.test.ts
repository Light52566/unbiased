import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { countryName, languageName } from '@/i18n/names';
import { resources } from '@/i18n/resources';
import { EU_COUNTRIES } from '@/sources/region';

const sourcesDir = join(__dirname, '..', '..', '..', '..', 'data', 'sources');

/** Every `country:` and `language:` value in the curated source lists. */
function sourceCodes() {
  const countries = new Set<string>();
  const languages = new Set<string>();
  for (const file of readdirSync(sourcesDir).filter((f) => f.endsWith('.yaml'))) {
    const text = readFileSync(join(sourcesDir, file), 'utf8');
    for (const [, key, value] of text.matchAll(/^\s+(country|language):\s*['"]?([A-Za-z-]+)/gm)) {
      (key === 'country' ? countries : languages).add(value!);
    }
  }
  return { countries: [...countries], languages: [...languages] };
}

describe('country and language names', () => {
  describe('without Intl.DisplayNames (Hermes on iOS and Android)', () => {
    const displayNames = Intl.DisplayNames;
    beforeEach(() => {
      delete (Intl as { DisplayNames?: unknown }).DisplayNames;
    });
    afterEach(() => {
      (Intl as { DisplayNames?: unknown }).DisplayNames = displayNames;
    });

    it('names countries and languages from the i18n tables', () => {
      expect(countryName('BE', 'en')).toBe('Belgium');
      expect(countryName('BE', 'tr')).toBe('Belçika');
      expect(countryName('be', 'tr-TR')).toBe('Belçika');
      expect(languageName('tr', 'en')).toBe('Turkish');
      expect(languageName('de', 'tr')).toBe('Almanca');
    });

    it('falls back to English for a UI language without a table, then to the code', () => {
      expect(countryName('DE', 'fr')).toBe('Germany');
      expect(countryName('JP', 'en')).toBe('JP');
      expect(languageName('ja', 'tr')).toBe('ja');
    });
  });

  it('prefers Intl.DisplayNames where the runtime has it', () => {
    expect(countryName('JP', 'en')).toBe('Japan');
    expect(languageName('ja', 'en')).toBe('Japanese');
  });

  it('has an en and tr name for every country and language in data/sources', () => {
    const { countries, languages } = sourceCodes();
    expect(countries.length).toBeGreaterThan(0);
    expect(languages.length).toBeGreaterThan(0);
    for (const locale of ['en', 'tr'] as const) {
      const names = resources[locale].names;
      const missingCountries = countries.filter((c) => !Object.hasOwn(names.countries, c));
      const missingLanguages = languages.filter((l) => !Object.hasOwn(names.languages, l));
      expect({ locale, missingCountries, missingLanguages }).toEqual({
        locale,
        missingCountries: [],
        missingLanguages: [],
      });
    }
  });

  it('names the launch regions’ countries and every EU member state in en and tr', () => {
    for (const locale of ['en', 'tr'] as const) {
      const names = resources[locale].names.countries;
      for (const code of [...EU_COUNTRIES, 'US', 'TR']) expect(names).toHaveProperty(code);
    }
  });
});
