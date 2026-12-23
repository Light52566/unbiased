import { useEffect } from 'react';

import { scrollToTop } from '@/components/scrollToTopHeader';

/** Where the page rests: 1 px down, so that Safari has something to scroll to the top. */
const REST = 1;
/** How long a page keeps moving after a finger lifts or the keyboard closes. */
const SETTLE_MS = 800;
/** Safari ignores a scroll set while its own is still running. */
const RESTORE_MS = 100;

// One pixel more than the window. Expo's own rule is `body{overflow:hidden}` with full height.
const PAGE_CSS =
  'html{overscroll-behavior-y:none}body{overflow:visible}' +
  'body::after{content:"";display:block;height:1px}';

function isIosBrowser(): boolean {
  const { userAgent, maxTouchPoints } = navigator;
  // iPads say they are Macs, but no Mac has a touch screen.
  return /iPhone|iPad|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1);
}

/**
 * Makes a tap on the iPhone's status bar scroll the open screen to its top in the browser.
 *
 * Safari scrolls only the page itself, and our page never moves: each screen scrolls inside
 * its own element. There is no event for the tap either. So the page is 1 px taller than the
 * window and rests 1 px down. The tap moves it to 0; we then scroll the open screen up and put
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
    let timer: ReturnType<typeof setTimeout> | undefined;

    const typing = () =>
      document.activeElement?.matches('input, textarea, select, [contenteditable]') ?? false;
    const restore = () => {
      // While the keyboard is open Safari places the page itself, to keep the field in view.
      if (!touching && !typing() && window.scrollY !== REST) window.scrollTo(0, REST);
    };
    const restoreSoon = (ms = RESTORE_MS) => {
      clearTimeout(timer);
      timer = setTimeout(restore, ms);
    };

    const onScroll = () => {
      if (window.scrollY > 0) return;
      const zoomed = (window.visualViewport?.scale ?? 1) > 1;
      if (!touching && !typing() && !zoomed && Date.now() > quietUntil) scrollToTop();
      restoreSoon();
    };
    const onTouchStart = () => {
      touching = true;
    };
    const onTouchEnd = (event: TouchEvent) => {
      touching = event.touches.length > 0;
      quietUntil = Date.now() + SETTLE_MS;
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
