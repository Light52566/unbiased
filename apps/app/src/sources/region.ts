import { CountryCodeSchema, type CountryCode, type Source } from '@unbiased/shared';

/**
 * Where the reader reads news from. A country code, or `EU` for the member states
 * together (ISO 3166 reserves `EU` for the Union, so it fits the same two-letter shape).
 */
export type Region = CountryCode;
export const RegionSchema = CountryCodeSchema;

/** The launch regions, offered first; any other country can be typed in. */
export const LAUNCH_REGIONS: readonly Region[] = ['US', 'EU', 'TR'];

/** The 27 EU member states. */
export const EU_COUNTRIES: readonly string[] = [
  'AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU',
  'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK',
]; // prettier-ignore

/** Official EU languages (minus English), for devices that report a language but no country. */
const EU_LANGUAGES = new Set(
  'bg cs da de el es et fi fr ga hr hu it lt lv mt nl pl pt ro sk sl sv'.split(' '),
);

export const regionCountries = (region: Region): readonly string[] =>
  region === 'EU' ? EU_COUNTRIES : [region];

interface DeviceLocale {
  languageCode: string | null;
  regionCode: string | null;
}

/**
 * The region to suggest on first run, from the device locales (expo-localization):
 * the first country the device names (an EU member suggests the EU), else the language
 * (Turkish suggests Türkiye, an EU language the EU), else the United States.
 */
export function detectRegion(locales: readonly Partial<DeviceLocale>[]): Region {
  for (const { regionCode } of locales) {
    const code = regionCode?.toUpperCase();
    if (code && RegionSchema.safeParse(code).success) {
      return EU_COUNTRIES.includes(code) ? 'EU' : code;
    }
  }
  for (const { languageCode } of locales) {
    const language = languageCode?.toLowerCase();
    if (language === 'tr') return 'TR';
    if (language && EU_LANGUAGES.has(language)) return 'EU';
  }
  return 'US';
}

/**
 * The predefined list for a region: curated sources from its countries, plus the sources
 * the reader added. Null (no source filter: every source) when nothing curated covers the
 * region yet, so a reader in a country we don't curate still gets a feed.
 */
export function defaultSourceIds(
  fromApi: Source[],
  custom: Source[],
  region: Region,
): string[] | null {
  const countries = regionCountries(region);
  const local = fromApi.filter((s) => s.isCurated && countries.includes(s.country));
  if (local.length === 0) return null;
  return [...new Set([...local, ...custom].map((s) => s.id))];
}

export { countryName } from '@/i18n/names';

/**
 * True when curated outlets cover the region but the reader's plan includes none of them
 * (GET /sources marks them all `locked`), as on Free for a country with no free outlet.
 * A region nothing curated covers is false: its feed draws on every outlet.
 */
export function noFreeOutlet(fromApi: Source[], region: Region): boolean {
  const countries = regionCountries(region);
  const local = fromApi.filter((s) => s.isCurated && countries.includes(s.country));
  return local.length > 0 && local.every((s) => s.locked);
}

/**
 * Where to send a reader whose region has no free outlet: the EU for a member state, else
 * the region the device suggests, else the United States; the first that differs from
 * `region` and has an outlet in the plan. Null when none does.
 */
export function fallbackRegion(
  fromApi: Source[],
  region: Region,
  suggested: Region,
): Region | null {
  const candidates: Region[] = [...(EU_COUNTRIES.includes(region) ? ['EU'] : []), suggested, 'US'];
  return candidates.find((c) => c !== region && !noFreeOutlet(fromApi, c)) ?? null;
}
