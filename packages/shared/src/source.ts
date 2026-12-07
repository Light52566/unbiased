import { z } from 'zod';

import { CountryCodeSchema, LanguageTagSchema } from './common.ts';

/** A news outlet (or one language edition of it). */
export const SourceSchema = z.object({
  id: z.uuid(),
  name: z.string().min(1),
  url: z.url(),
  /** Country the outlet is based in or primarily covers. */
  country: CountryCodeSchema,
  /** Main publishing language of this edition. */
  language: LanguageTagSchema,
  /** Owner or owning group, when known. */
  ownership: z.string().min(1).nullable(),
  /** True for sources on the curated lists in data/sources/. */
  isCurated: z.boolean(),
});
export type Source = z.infer<typeof SourceSchema>;
