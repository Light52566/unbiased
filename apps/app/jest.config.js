/** @type {import('jest').Config} */
const shared = {
  testPathIgnorePatterns: ['/node_modules/', '/dist/'],
  setupFilesAfterEnv: ['<rootDir>/src/test-utils/setup.ts'],
};

module.exports = {
  projects: [
    // Native (iOS/Android) runtime: every test except the web-only ones.
    {
      ...shared,
      displayName: 'native',
      preset: 'jest-expo',
      testPathIgnorePatterns: [...shared.testPathIgnorePatterns, '\\.web\\.test\\.tsx?$'],
    },
    // Web runtime (react-native-web in jsdom), for behaviour only the browser has.
    {
      ...shared,
      displayName: 'web',
      preset: 'jest-expo/web',
      testMatch: ['**/__tests__/**/*.web.test.ts?(x)'],
    },
  ],
};
