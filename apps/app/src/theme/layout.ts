import { StyleSheet } from 'react-native';

/** The widest a screen's content gets, so lines stay readable on desktop web. */
export const PAGE_MAX_WIDTH = 720;

/**
 * The shared page container: every screen puts this on its scroll view's
 * `contentContainerStyle` (or its root view). Phones are narrower than the cap, so they
 * still fill the width; wide windows get one centred column of the same width everywhere.
 */
export const layout = StyleSheet.create({
  page: { width: '100%', maxWidth: PAGE_MAX_WIDTH, alignSelf: 'center' },
});
