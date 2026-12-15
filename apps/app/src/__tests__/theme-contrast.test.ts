import { themes, type ColorScheme, type ThemeColors } from '@/theme/tokens';

/** WCAG 2 relative luminance of a `#RRGGBB` colour. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

// Text colours and the backgrounds they sit on. Tab labels sit on the surface.
const foregrounds: (keyof ThemeColors)[] = [
  'text',
  'textMuted',
  'primary',
  'tabActive',
  'tabInactive',
];
const backgrounds: (keyof ThemeColors)[] = ['background', 'surface'];

describe('theme contrast', () => {
  it('matches the reference ratios', () => {
    expect(contrast('#000000', '#FFFFFF')).toBeCloseTo(21);
    expect(contrast('#7A838F', '#F4F5F7')).toBeLessThan(4.5);
  });

  for (const scheme of Object.keys(themes) as ColorScheme[]) {
    const colors = themes[scheme].colors;
    for (const fg of foregrounds) {
      for (const bg of backgrounds) {
        it(`${scheme}: ${fg} on ${bg} meets WCAG AA (4.5:1)`, () => {
          expect(contrast(colors[fg], colors[bg])).toBeGreaterThanOrEqual(4.5);
        });
      }
    }
  }
});
