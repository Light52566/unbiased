import { readFileSync } from 'node:fs';
import { join } from 'node:path';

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

  it('ships the public RevenueCat App Store key, so store builds and OTA bundles can sell', () => {
    // Public by design; a secret RevenueCat key (sk_...) must never be here.
    expect(expo.extra.revenueCatIosKey).toMatch(/^appl_[A-Za-z0-9]+$/);
    // Android stays off until its key exists.
    expect(expo.extra).not.toHaveProperty('revenueCatAndroidKey');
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

  it('points store builds at the live API, so they never show the sample stories', () => {
    const { env } = easJson.build.production;
    expect(env.EXPO_PUBLIC_API_URL).toBe('https://beta.unbiasednews.app/api');
    expect(env).not.toHaveProperty('EXPO_PUBLIC_DEMO');
    // The same Sentry environment the OTA job sets (deploy.yml), or events would split in two.
    expect(env.EXPO_PUBLIC_SENTRY_DSN).toMatch(/^https:\/\/[0-9a-f]+@.+\.sentry\.io\/\d+$/);
    expect(env.EXPO_PUBLIC_SENTRY_ENVIRONMENT).toBe('beta');
  });

  it('names the App Store Connect app, which a submit from CI cannot ask for', () => {
    expect(easJson.submit.production.ios.ascAppId).toMatch(/^\d{9,}$/);
  });

  it('has a store-ready version and icon: 1024 px square, without transparency', () => {
    expect(expo.version).toMatch(/^[1-9]\d*\.\d+\.\d+$/);
    const png = readFileSync(join(__dirname, '../..', expo.icon));
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1024, 1024]);
    // PNG colour type 2 = RGB; Apple refuses an icon with an alpha channel (4 or 6).
    expect(png[25]).toBe(2);
  });

  it('uploads source maps from production builds without failing them when Sentry is unset', () => {
    expect(easJson.build.production.env.SENTRY_ALLOW_FAILURE).toBe('true');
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
