import { readFileSync } from 'fs';
import { join } from 'path';

// infra/prod/web.Dockerfile builds the web image that deploy.yml ships to the beta server.
const dockerfile = readFileSync(join(__dirname, '../../../../infra/prod/web.Dockerfile'), 'utf8');
const buildStage = dockerfile.split(/^FROM /m)[1] ?? '';

describe('web image', () => {
  it('installs CA certificates in the build stage, so sentry-cli can upload source maps', () => {
    // Without them the upload failed with "unable to get local issuer certificate" (#832).
    expect(buildStage).toMatch(/apt-get install[^\n]*ca-certificates/);
    expect(buildStage.indexOf('ca-certificates')).toBeLessThan(
      buildStage.indexOf('sentry-expo-upload-sourcemaps'),
    );
  });

  it('never serves source maps', () => {
    expect(buildStage).toMatch(/find \/web\/dist -name '\*\.map' -delete/);
  });
});
