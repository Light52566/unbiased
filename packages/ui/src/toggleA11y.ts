import type { AccessibilityState } from 'react-native';

export type ToggleRole = 'checkbox' | 'radio' | 'switch';

export interface ToggleA11yProps {
  accessibilityRole: ToggleRole;
  accessibilityState: AccessibilityState;
  'aria-checked': boolean;
}

/**
 * Accessibility props for a checkbox, radio or switch. Spread them on the Pressable:
 * `<Pressable {...toggleA11y('radio', selected)} />`.
 *
 * Native reads `accessibilityState.checked`; React Native Web 0.21 ignores it and
 * needs `aria-checked`, including when unchecked (axe's aria-required-attr). Setting
 * both here keeps them in step. The `unbiased-a11y/require-toggle-helper` lint rule
 * rejects a toggle role written anywhere else.
 */
export function toggleA11y(
  role: ToggleRole,
  checked: boolean,
  state?: Omit<AccessibilityState, 'checked'>,
): ToggleA11yProps {
  return {
    accessibilityRole: role,
    accessibilityState: { ...state, checked },
    'aria-checked': checked,
  };
}
