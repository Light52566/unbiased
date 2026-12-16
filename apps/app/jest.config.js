/** @type {import('jest').Config} */
const shared = {
  testPathIgnorePatterns: ['/node_modules/', '/dist/'],
  setupFilesAfterEnv: ['<rootDir>/src/test-utils/setup.ts'],
  // jest-expo's list, with every @sentry package (the SDK's dependencies ship ES modules).
  transformIgnorePatterns: [
    '/node_modules/(?!(.pnpm|react-native|@react-native|@react-native-community|expo|@expo|@expo-google-fonts|react-navigation|@react-navigation|@sentry|native-base|standard-navigation))',
    '/node_modules/react-native-reanimated/plugin/',
    '/node_modules/@react-native/babel-preset/',
  ],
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
      setupFilesAfterEnv: [...shared.setupFilesAfterEnv, '<rootDir>/src/test-utils/setup.web.ts'],
      testMatch: ['**/__tests__/**/*.web.test.ts?(x)'],
    },
  ],
};
