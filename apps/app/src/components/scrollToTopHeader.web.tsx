import { HeaderBackground } from 'expo-router/react-navigation';
import type { ComponentProps } from 'react';
import { Pressable, StyleSheet, type TextStyle } from 'react-native';

type HeaderBackgroundProps = Pick<ComponentProps<typeof HeaderBackground>, 'style'>;

/** Scrolls the open screen to its top. Screens behind it are inert and stay where they are. */
export function scrollToTop() {
  const scrolled = Array.from(document.querySelectorAll('div:not([inert], [inert] *)')).find(
    (element) => element.scrollTop > 0,
  );
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  // Not `scrollTo`: react-native-web replaces it on its scroll views with React Native's version.
  scrolled?.scroll({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' });
}

/**
 * Header options that scroll the open screen to its top when the bar is tapped. The tap area
 * sits behind the header's buttons, so those keep their own taps. It is a pointer shortcut
 * only (keyboards have Home), so it is not a tab stop.
 */
export const scrollToTopHeader = {
  headerBackground: ({ style }: HeaderBackgroundProps) => (
    <Pressable
      testID="header-scroll-to-top"
      focusable={false}
      onPress={scrollToTop}
      style={StyleSheet.absoluteFill}
    >
      <HeaderBackground style={style} />
    </Pressable>
  ),
  // Taps on the title fall through to the background.
  headerTitleStyle: { pointerEvents: 'none' } satisfies TextStyle,
};
