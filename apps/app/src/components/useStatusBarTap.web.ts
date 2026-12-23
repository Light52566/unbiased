import { useEffect } from 'react';

import { scrollToTop } from '@/components/scrollToTopHeader';

/** How long a page keeps moving after a finger lifts or the keyboard closes. */
const SETTLE_MS = 800;
/** Safari animates its scroll to the top, and drops a position set while that runs. */
const RESTORE_MS = 500;
/** How often to put the page back after a tap, in case Safari dropped the first one. */
const RESTORES_PER_TAP = 2;

// Two pixels more than the window, so there are two places to rest: see `restore`. Expo's own rule is `body{overflow:hidden}` with full height.
const PAGE_CSS =
  'html{overscroll-behavior-y:none}body{overflow:visible}' +
  'body::after{content:"";display:block;height:2px}';

function isIosBrowser(): boolean {
  const { userAgent, maxTouchPoints } = navigator;
  // iPads say they are Macs, but no Mac has a touch screen.
  return /iPhone|iPad|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1);
}

/**
 * Makes a tap on the iPhone's status bar scroll the open screen to its top in the browser.
 *
 * Safari scrolls only the page itself, and our page never moves: each screen scrolls inside
 * its own element. There is no event for the tap either. So the page is 2 px taller than the
 * window and rests 1 or 2 px down. The tap moves it to 0; we then scroll the open screen up and put
 * the page back. A page moved by a finger or by the keyboard is only put back.
 */
export function useStatusBarTap(): void {
  useEffect(() => {
    if (!isIosBrowser()) return;
    const style = document.createElement('style');
    style.textContent = PAGE_CSS;
    document.head.appendChild(style);

    let touching = false;
    /** Until then, a moving page is the tail of a drag or of the keyboard closing. */
    let quietUntil = 0;
    /** Whether the finger on the screen has moved the page itself, not a list in it. */
    let dragged = false;
    /** Times the page still has to be put back, whatever position it reports. */
    let restores = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const typing = () =>
      document.activeElement?.matches('input, textarea, select, [contenteditable]') ?? false;
    const restore = () => {
      // While the keyboard is open Safari places the page itself, to keep the field in view.
      // The end of the touch or of the typing calls this again.
      if (touching || typing()) return;
      if (restores === 0 && window.scrollY > 0) return;
      // After a dropped scroll the page can report the position it was given while the screen
      // is still at 0. Asking for the same position again does nothing, so ask for the other.
      window.scrollTo(0, window.scrollY === 1 ? 2 : 1);
      if (restores > 0) restores--;
      if (restores > 0) restoreSoon();
    };
    const restoreSoon = (ms = RESTORE_MS) => {
      clearTimeout(timer);
      timer = setTimeout(restore, ms);
    };

    const onScroll = () => {
      if (touching) dragged = true;
      if (window.scrollY > 0) return;
      const zoomed = (window.visualViewport?.scale ?? 1) > 1;
      if (!touching && !typing() && !zoomed && Date.now() > quietUntil) scrollToTop();
      restores = RESTORES_PER_TAP;
      restoreSoon();
    };
    const onTouchStart = () => {
      touching = true;
      dragged = false;
    };
    const onTouchEnd = (event: TouchEvent) => {
      touching = event.touches.length > 0;
      // Scrolling a list leaves the page alone, so a tap right after it counts.
      if (dragged) quietUntil = Date.now() + SETTLE_MS;
      restoreSoon(SETTLE_MS);
    };
    const onFocusOut = () => {
      quietUntil = Date.now() + SETTLE_MS;
      restoreSoon(SETTLE_MS);
    };
    const onResize = () => restoreSoon();

    const passive = { passive: true };
    window.addEventListener('scroll', onScroll, passive);
    window.addEventListener('touchstart', onTouchStart, passive);
    window.addEventListener('touchend', onTouchEnd, passive);
    window.addEventListener('touchcancel', onTouchEnd, passive);
    window.addEventListener('focusout', onFocusOut);
    window.addEventListener('resize', onResize);
    restore();
    return () => {
      clearTimeout(timer);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('touchstart', onTouchStart);
      window.removeEventListener('touchend', onTouchEnd);
      window.removeEventListener('touchcancel', onTouchEnd);
      window.removeEventListener('focusout', onFocusOut);
      window.removeEventListener('resize', onResize);
      style.remove();
    };
  }, []);
}
