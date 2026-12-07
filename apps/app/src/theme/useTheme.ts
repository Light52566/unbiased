import { useColorScheme } from 'react-native';

import { themes, type Theme } from './tokens';

/** The active theme, following the device's light/dark setting. */
export function useTheme(): Theme {
  return useColorScheme() === 'dark' ? themes.dark : themes.light;
}
