// Expo's Metro config plus Sentry's: bundles and source maps get matching debug ids, so
// uploaded source maps turn minified stack traces back into readable ones.
const { getSentryExpoConfig } = require('@sentry/react-native/metro');

module.exports = getSentryExpoConfig(__dirname);
