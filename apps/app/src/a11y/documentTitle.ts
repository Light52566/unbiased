/** Brand name; not translated. */
export const SITE_NAME = 'Unbiased';

/** The browser tab title for a screen: "Feed · Unbiased", or just the brand while loading. */
export function documentTitle(title: string | undefined): string {
  const trimmed = title?.trim();
  return trimmed ? `${trimmed} · ${SITE_NAME}` : SITE_NAME;
}
