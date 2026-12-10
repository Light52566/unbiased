import type { EvidenceSpan } from '@unbiased/shared';

/** One run of the snippet, highlighted when it is part of a quote behind a score. */
export interface Segment {
  text: string;
  highlighted: boolean;
}

/**
 * Where a quote sits in `text` as [start, end) string indices: at its offsets (UTF-16 code
 * units, so they index the string directly) when the quote is there, else its first
 * occurrence, else null (then it is not highlighted).
 */
export function locateSpan(text: string, span: EvidenceSpan): [number, number] | null {
  const { start, end } = span;
  if (text.slice(start, end) === span.quote) return [start, end];
  const found = text.indexOf(span.quote);
  return found >= 0 ? [found, found + span.quote.length] : null;
}

/** Splits `text` into plain and highlighted runs; overlapping quotes merge into one run. */
export function highlightSegments(text: string, spans: readonly EvidenceSpan[]): Segment[] {
  const ranges = spans
    .map((span) => locateSpan(text, span))
    .filter((range): range is [number, number] => range !== null)
    .sort((a, b) => a[0] - b[0]);

  const segments: Segment[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (end <= cursor) continue;
    const from = Math.max(start, cursor);
    if (from > cursor) segments.push({ text: text.slice(cursor, from), highlighted: false });
    const last = segments.at(-1);
    if (last?.highlighted && from === cursor) last.text += text.slice(from, end);
    else segments.push({ text: text.slice(from, end), highlighted: true });
    cursor = end;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), highlighted: false });
  return segments;
}
