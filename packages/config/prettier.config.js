// Shared Prettier preset. Reference it from a package.json with
//   "prettier": "@unbiased/config/prettier"

/** @type {import('prettier').Config} */
const config = {
  singleQuote: true,
  trailingComma: 'all',
  printWidth: 100,
  semi: true,
  endOfLine: 'lf',
};

export default config;
