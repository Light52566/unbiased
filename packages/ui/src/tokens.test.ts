/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { fontSize, lineHeight, spacing, themes } from './tokens';

// Component sources: everything in src/ except tests and the tokens themselves.
const sources = readdirSync(__dirname)
  .filter((file) => /\.tsx?$/.test(file))
  .filter((file) => !/\.test\.tsx?$/.test(file) && file !== 'tokens.ts')
  .map((file) => ({ file, text: readFileSync(join(__dirname, file), 'utf8') }));

const findings = (pattern: RegExp) =>
  sources.flatMap(({ file, text }) =>
    text
      .split('\n')
      .map((line, i) => ({ line: line.trim(), at: `${file}:${i + 1}` }))
      .filter(({ line }) => !line.startsWith('//') && !line.startsWith('*') && pattern.test(line))
      .map(({ line, at }) => `${at}  ${line}`),
  );

describe('design tokens', () => {
  it('finds the component sources', () => {
    expect(sources.map((s) => s.file)).toEqual(
      expect.arrayContaining(['AxisPicker.tsx', 'BiasMeter.tsx', 'StoryCard.tsx']),
    );
  });

  it('components use the type scale, not raw font sizes or line heights', () => {
    expect(findings(/\b(fontSize|lineHeight)\s*:\s*-?\d/)).toEqual([]);
  });

  // `'transparent'` is allowed: it means "no fill" (hollow markers), not a colour.
  it('components take colours from props, not literals', () => {
    expect(findings(/#[0-9a-f]{3,8}\b|\b(rgba?|hsla?)\(|['"](white|black)['"]/i)).toEqual([]);
  });

  it('has a line height for every step of the type scale, taller than the text', () => {
    for (const step of Object.keys(fontSize) as (keyof typeof fontSize)[]) {
      expect(lineHeight[step]).toBeGreaterThan(fontSize[step]);
    }
  });

  it('includes a small 12 size and shares the scales across schemes', () => {
    expect(fontSize.xs).toBe(12);
    expect(themes.light.fontSize).toBe(themes.dark.fontSize);
    expect(themes.light.spacing).toBe(spacing);
  });
});
