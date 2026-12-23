import { getHeaderTitle, Header } from 'expo-router/react-navigation';
import {
  type ComponentProps,
  createContext,
  type ReactNode,
  use,
  useEffect,
  useMemo,
  useState,
} from 'react';
import {
  AccessibilityInfo,
  Animated,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  StyleSheet,
  View,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useTheme } from '@/theme/useTheme';

/** The bar without the status bar above it. React Navigation's web default is 64. */
const BAR_HEIGHT = Platform.select({ ios: 44, android: 56, default: 48 });
/** How far a scroll must go one way before the bar reacts, so a resting finger does not. */
const THRESHOLD = 10;
const DURATION_MS = 180;

/** Decides from scroll positions whether the bar is hidden, and animates it. */
function createSlider(height: number) {
  /** 0 is shown, 1 is hidden. */
  const progress = new Animated.Value(0);
  let hidden = false;
  let reduceMotion = false;
  /** Where the current scroll direction started. Null when that is not known yet. */
  let anchor: number | null = 0;

  const slide = (next: boolean) => {
    if (next === hidden) return;
    hidden = next;
    Animated.timing(progress, {
      toValue: next ? 1 : 0,
      duration: reduceMotion ? 0 : DURATION_MS,
      useNativeDriver: Platform.OS !== 'web',
    }).start();
  };

  return {
    progress,
    setReduceMotion: (value: boolean) => {
      reduceMotion = value;
    },
    /** Another tab is on screen: show the bar. Its list may be scrolled already. */
    onTabFocus: () => {
      anchor = null;
      slide(false);
    },
    /** A list appeared (a new filter reloads the feed) or went away. It starts at its top. */
    onListChange: () => {
      anchor = 0;
      slide(false);
    },
    onScroll: ({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } = nativeEvent;
      // iOS bounces past both ends; that is not the reader changing direction.
      const end = Math.max(contentSize.height - layoutMeasurement.height, 0);
      const y = Math.min(Math.max(contentOffset.y, 0), end);
      anchor ??= y;
      if (y <= height) {
        anchor = y;
        slide(false);
      } else if (hidden ? anchor - y > THRESHOLD : y - anchor > THRESHOLD) {
        anchor = y;
        slide(!hidden);
      } else {
        anchor = hidden ? Math.max(anchor, y) : Math.min(anchor, y);
      }
    },
  };
}

type TopBar = ReturnType<typeof createSlider> & { height: number; statusBarHeight: number };

const TopBarContext = createContext<TopBar | null>(null);

/**
 * Holds the tabs' top bar, which floats over the screens: it slides away while the reader
 * scrolls down and comes back when they scroll up. Floating means the list keeps its size
 * and position while the bar moves.
 */
export function TopBarProvider({ children }: { children: (topBar: TopBar) => ReactNode }) {
  const statusBarHeight = useSafeAreaInsets().top;
  const height = BAR_HEIGHT + statusBarHeight;
  const slider = useMemo(() => createSlider(height), [height]);
  const topBar = useMemo(
    () => ({ ...slider, height, statusBarHeight }),
    [slider, height, statusBarHeight],
  );

  useEffect(() => {
    void AccessibilityInfo.isReduceMotionEnabled().then(slider.setReduceMotion);
    const subscription = AccessibilityInfo.addEventListener(
      'reduceMotionChanged',
      slider.setReduceMotion,
    );
    // react-native-web returns nothing where the browser has no matchMedia.
    return () => subscription?.remove();
  }, [slider]);

  return <TopBarContext value={topBar}>{children(topBar)}</TopBarContext>;
}

/** What a tab's screen needs to sit under the floating bar and to move it. */
export function useTopBar() {
  const topBar = use(TopBarContext);
  const [fallback] = useState(() => createSlider(0));
  const { onListChange, onScroll } = topBar ?? fallback;
  const height = topBar?.height ?? 0;
  return {
    /** Space to leave above the screen's content. */
    height,
    /** Spread on the screen's scroll view or list. */
    scrollProps: {
      ref: onListChange,
      onScroll,
      scrollEventThrottle: 16,
      scrollIndicatorInsets: { top: height },
    },
  };
}

type TabHeaderProps = Pick<ComponentProps<typeof Header>, 'layout'> & {
  options: Omit<ComponentProps<typeof Header>, 'title'> & { title?: string };
  route: { name: string };
};

/** The tabs' header, for the `header` option. Needs `headerTransparent`, so it floats. */
export function TabHeader({ layout, options, route }: TabHeaderProps) {
  const { colors } = useTheme();
  const topBar = use(TopBarContext);
  if (!topBar) return null;
  const { progress, height, statusBarHeight } = topBar;
  const translateY = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [0, statusBarHeight - height],
  });
  return (
    <>
      <Animated.View testID="top-bar" style={[styles.bar, { transform: [{ translateY }] }]}>
        <Header
          {...options}
          layout={layout}
          title={getHeaderTitle(options, route.name)}
          // Only the space it takes is transparent; the bar itself has a background.
          headerTransparent={false}
          headerStatusBarHeight={statusBarHeight}
          headerStyle={[options.headerStyle, { height }]}
        />
      </Animated.View>
      {/* The title slides behind this, not through the clock and the battery. */}
      <View
        style={[styles.statusBar, { height: statusBarHeight, backgroundColor: colors.surface }]}
      />
    </>
  );
}

// In a browser the page scrolls, and the bar has to stay at the top of the window.
const webBar = { position: 'fixed', top: 0, left: 0, right: 0 } as unknown as ViewStyle;

const styles = StyleSheet.create({
  bar: { pointerEvents: 'box-none', ...(Platform.OS === 'web' ? webBar : undefined) },
  statusBar: { position: 'absolute', top: 0, left: 0, right: 0, pointerEvents: 'none' },
});
