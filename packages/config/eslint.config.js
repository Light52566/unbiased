// Shared ESLint flat config for every TypeScript/JavaScript package.
// Usage in a package's eslint.config.js:
//   export { default } from '@unbiased/config/eslint';
// or extend it:
//   import base from '@unbiased/config/eslint';
//   export default [...base, { rules: { ... } }];
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

import requireToggleHelper from './eslint-rules/require-toggle-helper.js';

/** @type {import('eslint').Linter.Config[]} */
const config = [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/coverage/**',
      '**/.turbo/**',
      '**/.expo/**',
      '**/drizzle/meta/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node, ...globals.es2024 },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
      eqeqeq: ['error', 'smart'],
      'no-console': ['warn', { allow: ['warn', 'error'] }],
    },
  },
  {
    // Checkbox, radio and switch roles go through toggleA11y() so web gets aria-checked.
    files: ['**/*.{jsx,tsx}'],
    plugins: { 'unbiased-a11y': { rules: { 'require-toggle-helper': requireToggleHelper } } },
    rules: { 'unbiased-a11y/require-toggle-helper': 'error' },
  },
  {
    files: ['**/*.test.{js,ts,tsx}', '**/*.spec.{js,ts,tsx}'],
    rules: { 'no-console': 'off' },
  },
  // Must stay last: turns off stylistic rules that Prettier owns.
  prettier,
];

export default config;
