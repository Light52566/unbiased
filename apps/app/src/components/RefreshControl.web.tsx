import { type ComponentRef, useEffect, useEffectEvent, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  type RefreshControlProps,
  StyleSheet,
  View,
  type ViewProps,
  type ViewStyle,
} from 'react-native';

import { useTheme } from '@/theme/useTheme';

/** How far the spinner must come down for a release to refresh, in px. */
export const PULL_THRESHOLD = 64;
const MAX_PULL = 96;
/** The spinner moves slower than the finger, so a small slip does not refresh. */
const RESISTANCE = 0.5;
const SPINNER_SIZE = 40;
/** Turns off the browser's own pull-to-refresh, which reloads the page (`pageScrollCss.ts`). */
const pullMarker = { dataSet: { pullToRefresh: '' } } as ViewProps;

/**
 * Pull-to-refresh for touch browsers. react-native-web's own RefreshControl draws nothing and
 * never calls `onRefresh`. The page's scroll view passes itself in as `children`.
 */
export function RefreshControl({
  refreshing,
  onRefresh,
  progressViewOffset = 0,
  style,
  children,
}: RefreshControlProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const wrapper = useRef<ComponentRef<typeof View>>(null);
  const [pull, setPull] = useState(0);

  const canPull = useEffectEvent(() => !refreshing);
  const refresh = useEffectEvent(() => onRefresh?.());

  useEffect(() => {
    const node = wrapper.current as unknown as HTMLElement;
    let start: { x: number; y: number } | null = null;
    let pulling = false;
    let distance = 0;

    const reset = () => {
      start = null;
      pulling = false;
      distance = 0;
      setPull(0);
    };
    const onStart = (event: TouchEvent) => {
      reset();
      const touch = event.touches[0];
      if (touch && event.touches.length === 1 && window.scrollY <= 0 && canPull()) {
        start = { x: touch.clientX, y: touch.clientY };
      }
    };
    const onMove = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!start || !touch) return;
      const dy = touch.clientY - start.y;
      if (!pulling) {
        const dx = Math.abs(touch.clientX - start.x);
        if (dy === 0 && dx === 0) return;
        // An upward or sideways first move is a scroll, not a pull.
        if (dy <= dx) {
          start = null;
          return;
        }
        pulling = true;
      }
      // Keeps the page still (iOS would rubber-band it) while the spinner follows the finger.
      if (event.cancelable) event.preventDefault();
      distance = Math.min(Math.max(dy * RESISTANCE, 0), MAX_PULL);
      setPull(distance);
    };
    const onEnd = () => {
      const release = distance >= PULL_THRESHOLD;
      reset();
      if (release) refresh();
    };

    node.addEventListener('touchstart', onStart, { passive: true });
    // React attaches touchmove as passive, where preventDefault does nothing.
    node.addEventListener('touchmove', onMove, { passive: false });
    node.addEventListener('touchend', onEnd);
    node.addEventListener('touchcancel', reset);
    return () => {
      node.removeEventListener('touchstart', onStart);
      node.removeEventListener('touchmove', onMove);
      node.removeEventListener('touchend', onEnd);
      node.removeEventListener('touchcancel', reset);
    };
  }, []);

  const offset = refreshing ? PULL_THRESHOLD : pull;
  return (
    <View ref={wrapper} style={[style, styles.wrapper]} {...pullMarker}>
      {children}
      {offset > 0 ? (
        <View
          testID="refresh-spinner"
          style={[
            styles.spinner,
            {
              top: progressViewOffset,
              backgroundColor: colors.surface,
              borderColor: colors.border,
              opacity: Math.min(offset / PULL_THRESHOLD, 1),
              transform: [{ translateY: offset - SPINNER_SIZE }],
            },
          ]}
        >
          <ActivityIndicator
            accessibilityLabel={t('feed.loading')}
            animating={refreshing || pull >= PULL_THRESHOLD}
            hidesWhenStopped={false}
            color={colors.primary}
          />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: { flex: 1 },
  spinner: {
    // Stays in view when the reader scrolls on while the stories load.
    ...({ position: 'fixed' } as unknown as ViewStyle),
    left: 0,
    right: 0,
    marginHorizontal: 'auto',
    width: SPINNER_SIZE,
    height: SPINNER_SIZE,
    borderRadius: SPINNER_SIZE / 2,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    pointerEvents: 'none',
  },
});
