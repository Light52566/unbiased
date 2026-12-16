import { toggleA11y } from './toggleA11y';

describe('toggleA11y', () => {
  it('sets aria-checked next to accessibilityState, checked or not', () => {
    expect(toggleA11y('checkbox', true)).toEqual({
      accessibilityRole: 'checkbox',
      accessibilityState: { checked: true },
      'aria-checked': true,
    });
    expect(toggleA11y('radio', false)).toEqual({
      accessibilityRole: 'radio',
      accessibilityState: { checked: false },
      'aria-checked': false,
    });
  });

  it('keeps other state, and checked always wins', () => {
    expect(toggleA11y('radio', true, { disabled: true })).toEqual({
      accessibilityRole: 'radio',
      accessibilityState: { disabled: true, checked: true },
      'aria-checked': true,
    });
  });
});
