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
    expect(expo.plugins).toContain('@sentry/react-native');
  });
});
