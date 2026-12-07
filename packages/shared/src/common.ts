import { z } from 'zod';

/** ISO 3166-1 alpha-2 country code in canonical upper case, e.g. `US`, `TR`, `DE`. */
export const CountryCodeSchema = z
  .string()
  .regex(/^[A-Z]{2}$/, 'Expected an ISO 3166-1 alpha-2 country code, e.g. "US" or "TR"');
export type CountryCode = z.infer<typeof CountryCodeSchema>;

/**
 * BCP 47 language tag in canonical casing: language, optional script, optional region.
 * Examples: `en`, `tr`, `en-US`, `pt-BR`, `zh-Hant-TW`, `es-419`.
 */
export const LanguageTagSchema = z
  .string()
  .regex(
    /^[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|\d{3}))?$/,
    'Expected a BCP 47 language tag, e.g. "en", "tr" or "pt-BR"',
  );
export type LanguageTag = z.infer<typeof LanguageTagSchema>;

/** ISO 8601 timestamp with an explicit offset (`Z` or `+03:00`), as sent over JSON. */
export const TimestampSchema = z.iso.datetime({ offset: true });
export type Timestamp = z.infer<typeof TimestampSchema>;

/** Text keyed by UI locale. English is required as the fallback. */
export const LocalizedTextSchema = z
  .record(LanguageTagSchema, z.string().min(1))
  .refine((text) => typeof text.en === 'string', {
    message: 'English ("en") text is required as the fallback',
  });
export type LocalizedText = z.infer<typeof LocalizedTextSchema>;
