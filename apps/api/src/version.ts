import { readFileSync } from 'node:fs';

/** APP_VERSION (set in the image, e.g. the git sha) wins over package.json. */
export function resolveVersion(env: NodeJS.ProcessEnv = process.env): string {
  if (env.APP_VERSION) return env.APP_VERSION;
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
  };
  return pkg.version;
}
