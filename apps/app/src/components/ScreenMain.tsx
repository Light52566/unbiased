import type { ReactElement } from 'react';
import { Platform, StyleSheet, View } from 'react-native';

/**
 * Puts a screen's content in a `main` landmark on web, so screen reader users can jump to
 * it (axe's landmark-one-main and region). Each navigator passes its screens through this
 * as `screenLayout`, so the header and the tab bar stay outside. The screens behind the
 * one in front are `inert`, which keeps their `main` out of the way. The apps are unchanged.
 */
export function ScreenMain({ children }: { children: ReactElement }): ReactElement {
  if (Platform.OS !== 'web') return children;
  return (
    <View role="main" style={styles.main}>
      {children}
    </View>
  );
}

/** `screenLayout` for a navigator whose screens are pages. */
export const mainScreenLayout = ({ children }: { children: ReactElement }) => (
  <ScreenMain>{children}</ScreenMain>
);

/** `screenLayout` for the root stack: the tabs get theirs from the tab navigator. */
export const rootScreenLayout = ({
  route,
  children,
}: {
  route: { name: string };
  children: ReactElement;
}) => (route.name === '(tabs)' ? children : <ScreenMain>{children}</ScreenMain>);

const styles = StyleSheet.create({
  main: { flex: 1 },
});
