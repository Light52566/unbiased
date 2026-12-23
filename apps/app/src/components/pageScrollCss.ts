import { WEB_FOOTER_ID } from '@/components/WebFooter';

/** The screen in front. The screens behind it are `inert`. */
const PAGE = '[data-page-scroll]:not([inert] *)';
const FOOTER_HEIGHT = 25;
/** The header of a screen in the stack. The tabs' bar places itself (see `TopBar.tsx`). */
const STACK_HEADER = `div:has(${PAGE})>div:has([data-testid="header-scroll-to-top"]):not(:has([data-testid="top-bar"],${PAGE}))`;

/**
 * The bars that stay at the top of the window while the page scrolls. Safari 26 tints the
 * strip behind the clock with the background of such a bar, not the body's. These boxes are
 * transparent (the header inside them has the colour), so `+html.tsx` paints them.
 */
export const TOP_BARS = `[data-testid="top-bar"],${STACK_HEADER}`;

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

  `div:has(${PAGE}){position:relative!important;flex:1 0 auto!important;overflow:visible!important}`,
  // Screens behind keep their layout, so that going back finds everything where it was, but
  // they are cut to the size of the screen in front.
  'div[inert]{display:flex!important;visibility:hidden!important;overflow:hidden!important}',

  `${STACK_HEADER}{position:sticky!important;top:0}`,
  'div:has(>[role="tablist"]){position:sticky!important;bottom:0}',
  `@media (min-width:768px){#${WEB_FOOTER_ID}{position:sticky;bottom:0;height:${FOOTER_HEIGHT}px;z-index:1}` +
    `div:has(>[role="tablist"]){bottom:${FOOTER_HEIGHT}px}}`,
].join('');
