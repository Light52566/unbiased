import base from '@unbiased/config/eslint';
import globals from 'globals';

import noRawJsxText from './eslint-rules/no-raw-jsx-text.js';

export default [
  ...base,
  {
    // CommonJS files that Expo, Jest and ESLint load with require().
    files: [
      'jest.config.js',
      'server.js',
      'app.config.js',
      'metro.config.js',
      'eslint-rules/**/*.js',
    ],
    languageOptions: { sourceType: 'commonjs', globals: globals.node },
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  {
    // No UI string may be hard-coded: launch covers several languages.
    files: ['src/**/*.tsx'],
    ignores: ['**/*.test.tsx'],
    plugins: { unbiased: { rules: { 'no-raw-jsx-text': noRawJsxText } } },
    rules: { 'unbiased/no-raw-jsx-text': 'error' },
  },
  {
    files: ['**/*.test.{ts,tsx}'],
    languageOptions: { globals: globals.jest },
  },
];
