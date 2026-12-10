import { useSyncExternalStore } from 'react';
import { Appearance } from 'react-native';

import { themes, type Theme } from './tokens';

type Scheme = 'light' | 'dark';

function subscribe(onChange: () => void): () => void {
  const subscription = Appearance.addChangeListener(onChange);
  return () => subscription.remove();
}

function getScheme(): Scheme {
  return Appearance.getColorScheme() === 'dark' ? 'dark' : 'light';
}

// The web server cannot see the reader's setting, so it always renders light.
function getServerScheme(): Scheme {
  return 'light';
}

/**
 * The active theme, following the device's light/dark setting.
 *
 * On web the page is rendered on the server first. React's own `useColorScheme` (from
 * react-native-web) reads the real scheme during hydration, so React keeps the server's
 * light styles in the DOM and never fixes them: the feed header and tab bar stayed light
 * in dark mode. `useSyncExternalStore` hydrates with the server's value, then re-renders
 * with the reader's, so every theme-dependent style is updated.
 */
export function useTheme(): Theme {
  return themes[useSyncExternalStore(subscribe, getScheme, getServerScheme)];
}
