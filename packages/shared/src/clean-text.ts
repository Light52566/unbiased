/**
 * Characters that readers cannot see but that do harm in stored or scored text: control
 * characters (Postgres refuses U+0000, a terminal obeys U+001B), lone surrogates (not valid
 * UTF-8) and Unicode tag characters (U+E0000 to U+E007F), which can hide instructions to an
 * LLM. Tab, line feed and carriage return stay.
 */
const HIDDEN = /[^\P{Cc}\t\n\r]|\p{Cs}|[\u{E0000}-\u{E007F}]/gu;

/** Embeddings, overrides and isolates: they can make text display in another order. */
const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/g;

/** Something a reader can see: not whitespace, a control or an invisible format character. */
const VISIBLE = /[^\p{C}\p{Z}\s]/u;

/**
 * Text a person typed, without hidden characters or text-direction controls. Joiners stay:
 * Persian, Indic scripts and emoji need them.
 */
export function cleanText(text: string): string {
  return text.replace(HIDDEN, '').replace(BIDI_CONTROLS, '');
}

/**
 * `text` with every hidden character replaced by as many spaces as it has UTF-16 units, so
 * offsets into the result are also offsets into `text`.
 */
export function blankHiddenCharacters(text: string): string {
  return text.replace(HIDDEN, (hidden) => ' '.repeat(hidden.length));
}

export function hasVisibleText(text: string): boolean {
  return VISIBLE.test(text);
}
