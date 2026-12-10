/**
 * Strings for BiasMeter, one set per UI language. Placeholders use `{{name}}`, like the
 * app's i18next files, so word order can differ per language.
 * To add a language, copy `en` and translate every value; tsc fails on a missing key.
 */
const en = {
  /** Shown on the meter and read by screen readers when the scorer has no evaluation set yet. */
  uncalibrated: 'Uncalibrated',
  uncalibratedHint: 'Not yet checked against labelled articles for this country and language.',
  /** Accessible name of the scale toggle. */
  scale: 'Scale',
  global: 'Global',
  relative: 'Relative',
  /** `{{axis}}` is the axis name, `{{position}}` is `toward` or `centre`. */
  summary: '{{axis}}: {{position}}.',
  toward: '{{amount}} toward {{pole}}',
  centre: 'centre',
  band: 'Likely range: {{low}} to {{high}}.',
  /** Used instead of `band` when the range has one end on each side of the centre. */
  bandAcrossCentre: 'Likely range: across the centre, from {{low}} to {{high}}.',
  /** `{{reference}}` is already translated by the caller, e.g. "the Türkiye average". */
  relativeTo: 'Compared with {{reference}}.',
};

export type BiasMeterStrings = typeof en;

const tr: BiasMeterStrings = {
  uncalibrated: 'Kalibre edilmedi',
  uncalibratedHint: 'Bu ülke ve dil için henüz etiketli haberlerle doğrulanmadı.',
  scale: 'Ölçek',
  global: 'Küresel',
  relative: 'Göreli',
  summary: '{{axis}}: {{position}}.',
  toward: '{{pole}} yönünde {{amount}}',
  centre: 'merkezde',
  band: 'Olası aralık: {{low}} ile {{high}} arası.',
  bandAcrossCentre: 'Olası aralık: merkezin iki yanında, {{low}} ile {{high}} arası.',
  relativeTo: '{{reference}} ile karşılaştırıldığında.',
};

export const biasMeterStrings = { en, tr } satisfies Record<string, BiasMeterStrings>;

/** Strings for a UI locale such as `tr` or `en-GB`; falls back to English. */
export function getBiasMeterStrings(locale: string): BiasMeterStrings {
  const base = locale.toLowerCase().split('-')[0] ?? '';
  return Object.hasOwn(biasMeterStrings, base)
    ? biasMeterStrings[base as keyof typeof biasMeterStrings]
    : en;
}

/** Replaces `{{name}}` placeholders; unknown names are left as is. */
export function interpolate(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => values[name] ?? match);
}
