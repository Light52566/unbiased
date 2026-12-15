// Design tokens for light and dark themes. Components read these through
// useTheme() and never hard-code colours, so both schemes stay in sync.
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
}

export interface Theme {
  scheme: ColorScheme;
  colors: ThemeColors;
  spacing: { xs: number; sm: number; md: number; lg: number; xl: number };
  radius: { sm: number; md: number; lg: number };
  fontSize: { sm: number; md: number; lg: number; xl: number };
}

const shared = {
  spacing: { xs: 4, sm: 8, md: 16, lg: 24, xl: 32 },
  radius: { sm: 4, md: 8, lg: 16 },
  fontSize: { sm: 13, md: 16, lg: 20, xl: 28 },
} as const;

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
    },
    ...shared,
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
    },
    ...shared,
  },
};
