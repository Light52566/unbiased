import appJson from '../../app.json';
import easJson from '../../eas.json';

const { expo } = appJson;

describe('EAS config', () => {
  it('links the Expo project', () => {
    expect(expo.owner).toBe('light52566');
    expect(expo.extra.eas.projectId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it('uses store IDs that reverse the unbiasednews.app domain we own', () => {
    // Store IDs are permanent after the first upload, so they must match a domain we control.
    expect(expo.ios.bundleIdentifier).toBe('app.unbiasednews');
    expect(expo.android.package).toBe('app.unbiasednews');
  });

  it('points updates at the linked project', () => {
    expect(expo.updates.url).toBe(`https://u.expo.dev/${expo.extra.eas.projectId}`);
  });

  it('sets a runtimeVersion policy so OTA updates only reach compatible builds', () => {
    expect(expo.runtimeVersion.policy).toBe('appVersion');
  });

  it.each(['development', 'preview', 'production'] as const)(
    'maps the %s build profile to the channel of the same name',
    (profile) => {
      expect(easJson.build[profile].channel).toBe(profile);
    },
  );

  it('uploads source maps from production builds without failing them when Sentry is unset', () => {
    expect(easJson.build.production.env).toEqual({ SENTRY_ALLOW_FAILURE: 'true' });
    expect(easJson.build.preview.env.SENTRY_DISABLE_AUTO_UPLOAD).toBe('true');
    expect(easJson.build.development.env.SENTRY_DISABLE_AUTO_UPLOAD).toBe('true');
    expect(expo.plugins).toContainEqual(['@sentry/react-native', expect.anything()]);
  });

  it('gives the Sentry plugin options, so sentry-expo-upload-sourcemaps can read its config', () => {
    // The upload script only reads plugin options from an array entry; a bare string made it
    // exit with "Could not resolve Sentry configuration" when SENTRY_URL was unset (#737).
    const sentry = expo.plugins.find(
      (p): p is [string, { url: string }] => Array.isArray(p) && p[0] === '@sentry/react-native',
    );
    expect(sentry?.[1].url).toBe('https://sentry.io/');
  });
});
