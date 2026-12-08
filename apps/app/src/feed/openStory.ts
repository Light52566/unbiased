import { Linking } from 'react-native';

/**
 * Story URLs come from scraped sources, so only open plain web links. Other
 * schemes (javascript:, intent:, file:, …) could run code or open other apps.
 */
export function isWebUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

export function openStory(url: string): void {
  if (isWebUrl(url)) void Linking.openURL(url);
}
