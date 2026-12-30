import { WEB_FOOTER_ID } from '@/components/WebFooter';

/** The screen in front. The screens behind it are `inert`. */
const PAGE = '[data-page-scroll]:not([inert] *)';
/** The header of a screen in the stack. The tabs' bar places itself (see `TopBar.tsx`). */
const STACK_HEADER = `div:has(${PAGE})>div:has([data-testid="header-scroll-to-top"]):not(:has([data-testid="top-bar"],${PAGE}))`;
const FOOTER_HEIGHT = 25;

/**
 * Lets the web page itself scroll (see `PageScroll.web.tsx`). React Navigation builds every
 * screen as a box the size of the window, which cannot grow, and offers no option for it. So
 * the boxes around the screen in front become part of the page here, and the bars stick to
 * the window's edges. `!important` is for React Navigation's inline styles.
 */
export const pageScrollCss = [
  // Without a stable gutter the page would shift when a dialog hides the scroll bar.
  'html{scrollbar-gutter:stable}',
  // Keeps an item focused with the keyboard from ending up behind the bars. Not
  // `scroll-padding`: with that, focusing a tab in the bar would move the page too.
  '[data-page-scroll] :is(a,button,input,textarea,[tabindex]){scroll-margin:72px 0 88px}',
  '#root{display:flex;flex-direction:column;min-height:100vh;min-height:100dvh}',
  'html:has([data-pull-to-refresh]:not([inert] *)){overscroll-behavior-y:contain}',
  // The page behind an open dialog stays still.
  'html:has([role="dialog"][aria-modal="true"]){overflow:hidden}',

  // `main` is the landmark around each screen (see `ScreenMain.tsx`).
  `:is(div,main):has(${PAGE}){position:relative!important;flex:1 0 auto!important;overflow:visible!important}`,
  // Screens behind keep their layout, so that going back finds everything where it was, but
  // they are cut to the size of the screen in front.
  'div[inert]{display:flex!important;visibility:hidden!important;overflow:hidden!important}',

  `${STACK_HEADER}{position:sticky!important;top:0}`,
  // Safari 26 paints the strip behind the clock with the background of the bar at the top. It
  // looks only at the bar itself, and our colour is on a layer inside it. Without this Safari
  // keeps the first colour it saw, which is light: the server cannot know the reader's scheme.
  // `div` makes the rule stronger than react-native-web's own transparent background.
  `div[data-testid="top-bar"],${STACK_HEADER}{background-color:var(--surface)}`,
  'div:has(>[role="tablist"]){position:sticky!important;bottom:0}',
  `@media (min-width:768px){#${WEB_FOOTER_ID}{position:sticky;bottom:0;height:${FOOTER_HEIGHT}px;z-index:1}` +
    `div:has(>[role="tablist"]){bottom:${FOOTER_HEIGHT}px}}`,
].join('');
