import type { SwitchProps } from 'react-native';

import type { Theme } from './tokens';

type SwitchColors = Pick<SwitchProps, 'trackColor' | 'thumbColor' | 'ios_backgroundColor'> & {
  /** react-native-web only: the thumb when on. Its default is teal. */
  activeThumbColor: string;
};

/**
 * Colours for a `Switch`, so it uses the app's `primary` instead of the platform default
 * (teal on Android and web). The track is `primary` when on and `border` when off; the thumb
 * stays light in both schemes (like iOS) so it reads against either track.
 */
export function switchColors({ scheme, colors }: Theme): SwitchColors {
  const thumb = scheme === 'dark' ? colors.text : colors.background;
  return {
    trackColor: { false: colors.border, true: colors.primary },
    thumbColor: thumb,
    activeThumbColor: thumb,
    ios_backgroundColor: colors.border,
  };
}
