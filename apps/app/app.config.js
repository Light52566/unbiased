// Extends app.json with the git commit being built, read at runtime by src/monitoring.ts to tag
// error reports. EAS Build sets EAS_BUILD_GIT_COMMIT_HASH, the web image gets APP_VERSION
// (infra/prod/web.Dockerfile) and `eas update` in GitHub Actions has GITHUB_SHA.

/** The commit being built, or undefined for local builds. */
function buildCommit(env) {
  const sha = env.EAS_BUILD_GIT_COMMIT_HASH || env.APP_VERSION || env.GITHUB_SHA;
  return sha && sha.trim() ? sha.trim() : undefined;
}

module.exports = ({ config }) => ({
  ...config,
  extra: { ...config.extra, commit: buildCommit(process.env) },
});
module.exports.buildCommit = buildCommit;
