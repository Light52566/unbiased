/** Thrown by normaliseHomepage when the input is not an absolute URL. */
export class InvalidUrlError extends Error {
  readonly input: string;
  constructor(input: string) {
    super(`Not a valid URL: ${JSON.stringify(input.slice(0, 200))}`);
    this.name = 'InvalidUrlError';
    this.input = input;
  }
}

/**
 * Canonical spelling of a homepage URL, used for the duplicate check and as the
 * `sources.url` key: lower-case host (IDN hosts become punycode), no default
 * port, and no trailing slash on a path. A bare origin keeps its single "/", so
 * `https://Example.com:443` and `https://example.com/` both become `https://example.com/`.
 * Throws InvalidUrlError when the input does not parse.
 */
export function normaliseHomepage(homepage: string): string {
  let url: URL;
  try {
    url = new URL(homepage);
  } catch {
    throw new InvalidUrlError(homepage);
  }
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.href;
}
