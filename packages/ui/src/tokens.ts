// Design tokens shared by the app and the components in this package. Components take
// colours from the theme (passed in by the app) and sizes from the scales below, and
// never hard-code either, so every screen stays on one scale in both schemes.
// `tokens.test.ts` fails if a component in `src/` uses a raw font size or colour.
export type ColorScheme = 'light' | 'dark';

export interface ThemeColors {
  background: string;
  surface: string;
  text: string;
  textMuted: string;
  border: string;
  primary: string;
  tabActive: string;
  tabInactive: string;
  /**
   * Colours that tell outlets apart on one chart (the event page's dots and row swatches).
   * Okabe–Ito hues, which stay distinct with the common colour-vision deficiencies, shaded
   * per scheme so each is at least 3:1 against the background and the surface. Colour is
   * never the only cue: charts label or highlight outlets as well.
   */
  outlets: readonly string[];
}

/** Space between and inside elements, in density-independent pixels. */
export const spacing = { xxs: 2, xs: 4, sm: 8, md: 16, lg: 24, xl: 32 } as const;

/** Corner radii. */
export const radius = { sm: 4, md: 8, lg: 16 } as const;

/** Type scale. `xs` is for badges and axis pole labels. */
export const fontSize = { xs: 12, sm: 13, md: 16, lg: 20, xl: 28 } as const;

/** Line height for each step of the type scale, for text that wraps. */
export const lineHeight = { xs: 16, sm: 18, md: 22, lg: 26, xl: 34 } as const;

export interface Theme {
  scheme: ColorScheme;
  colors: ThemeColors;
  spacing: typeof spacing;
  radius: typeof radius;
  fontSize: typeof fontSize;
  lineHeight: typeof lineHeight;
}

const scales = { spacing, radius, fontSize, lineHeight } as const;

export const themes: Record<ColorScheme, Theme> = {
  light: {
    scheme: 'light',
    colors: {
      background: '#FFFFFF',
      surface: '#F4F5F7',
      text: '#111418',
      textMuted: '#5B6470',
      border: '#DDE1E6',
      primary: '#2457D6',
      tabActive: '#2457D6',
      // Same as textMuted: the old #7A838F was 3.5:1 on the tab bar, under WCAG AA.
      tabInactive: '#5B6470',
      // Blue, vermillion, green, reddish purple, orange, sky blue, yellow, grey.
      outlets: [
        '#0072B2',
        '#C24F00',
        '#007A5A',
        '#B4478C',
        '#8F6500',
        '#2B7BB0',
        '#6B6600',
        '#5B6470',
      ],
    },
    ...scales,
  },
  dark: {
    scheme: 'dark',
    colors: {
      background: '#0E1116',
      surface: '#181C23',
      text: '#F2F4F7',
      textMuted: '#A3ABB6',
      border: '#2A303A',
      primary: '#7FA2FF',
      tabActive: '#7FA2FF',
      // Same as textMuted: the old #6F7885 was 3.8:1 on the tab bar, under WCAG AA.
      tabInactive: '#A3ABB6',
      // The same hues in the same order, lighter for the dark background.
      outlets: [
        '#5C9EFF',
        '#FF7A33',
        '#00B386',
        '#E08CC0',
        '#E69F00',
        '#56B4E9',
        '#F0E442',
        '#D8DDE3',
      ],
    },
    ...scales,
  },
};
