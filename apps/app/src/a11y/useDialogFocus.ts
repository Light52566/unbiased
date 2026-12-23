import { useEffect, useRef } from 'react';
import { Platform, type HostInstance } from 'react-native';

// What Tab can land on. React Native Web renders pressables as elements with tabindex="0".
const TABBABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), ' +
  'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const tabbables = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>(TABBABLE)].filter(
    (el) => el.getAttribute('aria-disabled') !== 'true',
  );

/**
 * Keyboard focus for a modal dialog on web, where React Native's Modal does not manage it:
 * on open it moves to the first checkbox (or the first control), Tab and Shift+Tab wrap
 * inside the dialog, and on close it goes back to the opener. Native platforms are untouched.
 *
 * Put `dialogRef` on the dialog's container and `openerRef` on the button that opens it.
 */
export function useDialogFocus(open: boolean) {
  const dialogRef = useRef<HostInstance>(null);
  const openerRef = useRef<HostInstance>(null);

  useEffect(() => {
    if (!open || Platform.OS !== 'web') return;
    // On web, host refs are DOM elements.
    const dialog = dialogRef.current as unknown as HTMLElement | null;
    const opener = openerRef.current as unknown as HTMLElement | null;
    if (!dialog) return;
    (dialog.querySelector<HTMLElement>('[role="checkbox"]') ?? tabbables(dialog)[0])?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      const all = tabbables(dialog);
      const first = all[0];
      const last = all[all.length - 1];
      if (!first || !last) return;
      const active = document.activeElement;
      const inside = active instanceof Node && dialog.contains(active);
      if (event.shiftKey && (!inside || active === first)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (!inside || active === last)) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [open]);

  return { dialogRef, openerRef };
}
