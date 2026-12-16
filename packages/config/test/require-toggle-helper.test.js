import { test } from 'node:test';

import { RuleTester } from 'eslint';
import tseslint from 'typescript-eslint';

import eslintConfig from '@unbiased/config/eslint';
import rule from '../eslint-rules/require-toggle-helper.js';

RuleTester.describe = (_name, fn) => fn();
RuleTester.it = (name, fn) => test(name, fn);
RuleTester.itOnly = (name, fn) => test(name, { only: true }, fn);

const tester = new RuleTester({
  languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
});

/** @param {string} role */
const error = (role) => ({ messageId: 'inlineToggle', data: { role } });

tester.run('require-toggle-helper', rule, {
  valid: [
    "<Pressable {...toggleA11y('radio', selected)} onPress={onPress} />",
    "<Pressable {...toggleA11y('checkbox', saved, { disabled })} />",
    '<Text accessibilityRole="header" />',
    '<View accessibilityRole="radiogroup" />',
    "<Pressable accessibilityRole={busy ? 'button' : 'link'} />",
    '<Pressable accessibilityRole={role} />',
  ],
  invalid: [
    // The bug this guards against: native state set, web aria-checked forgotten.
    {
      code: '<Pressable accessibilityRole="checkbox" accessibilityState={{ checked }} />',
      errors: [error('checkbox')],
    },
    // Still inline even with aria-checked: the helper is the one place that sets it.
    {
      code: '<Pressable accessibilityRole="radio" accessibilityState={{ checked }} aria-checked={checked} />',
      errors: [error('radio')],
    },
    { code: '<div role="switch" />', errors: [error('switch')] },
    { code: "<Pressable accessibilityRole={'radio'} />", errors: [error('radio')] },
    { code: '<Pressable accessibilityRole={`checkbox`} />', errors: [error('checkbox')] },
    {
      code: "<Pressable accessibilityRole={checked === undefined ? 'button' : 'checkbox'} />",
      errors: [error('checkbox')],
    },
    { code: "<Pressable role={toggle && 'radio'} />", errors: [error('radio')] },
    { code: "<Pressable accessibilityRole={'radio' as const} />", errors: [error('radio')] },
  ],
});

test('the shared preset turns the rule on for JSX files', () => {
  const entry = eslintConfig.find((c) => c.rules?.['unbiased-a11y/require-toggle-helper']);
  if (entry?.rules?.['unbiased-a11y/require-toggle-helper'] !== 'error') {
    throw new Error('unbiased-a11y/require-toggle-helper must be an error in the shared preset');
  }
});
