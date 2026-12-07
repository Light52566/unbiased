import base from '@unbiased/config/eslint';
import globals from 'globals';

export default [
  ...base,
  {
    // CommonJS config files that Expo and Jest load with require().
    files: ['jest.config.js'],
    languageOptions: { sourceType: 'commonjs', globals: globals.node },
  },
  {
    files: ['**/*.test.{ts,tsx}'],
    languageOptions: { globals: globals.jest },
  },
];
