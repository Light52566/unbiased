import { useState } from 'react';
import { Platform, type ModalProps, type ViewProps } from 'react-native';

export interface DialogA11y {
  /** Spread on the `Modal`. */
  modal: ModalProps;
  /** Spread on the view inside the `Modal` that holds the dialog's content. */
  content: ViewProps;
}

const dialogRole = (label: string): ViewProps => ({
  accessibilityViewIsModal: true,
  'aria-modal': true,
  role: 'dialog',
  'aria-label': label,
});

/**
 * Accessibility props that make a `Modal` one named dialog.
 *
 * On web, React Native Web's `Modal` renders its own `aria-modal` wrapper, which becomes
 * `role="dialog"` once its opening animation has ended (`onShow`), and passes other props on
 * to it. So the name goes on that wrapper, and our content view is the dialog only until
 * then: one named dialog at any moment, never a nameless one around ours (axe's
 * aria-dialog-name). In the apps `Modal` has no role, so the content view is the dialog.
 */
export function useDialogA11y(open: boolean, label: string): DialogA11y {
  const [shown, setShown] = useState(false);
  // Closing resets it, so the next opening starts with our view as the dialog again.
  if (!open && shown) setShown(false);

  if (Platform.OS !== 'web') return { modal: {}, content: dialogRole(label) };
  return {
    modal: { 'aria-label': label, onShow: () => setShown(true) },
    content: shown ? {} : dialogRole(label),
  };
}
