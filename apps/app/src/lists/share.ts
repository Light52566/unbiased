import { ApiError, ListShareSchema } from '@unbiased/shared';
import { Platform, Share } from 'react-native';

import { apiBaseUrl } from '@/api/client';
import { sessionFetch } from '@/settings/api';

interface WebOriginInput {
  /** `EXPO_PUBLIC_WEB_URL`, if set. */
  webUrl: string | undefined;
  apiUrl: string;
  os: string;
  /** The page's origin on the web. */
  pageOrigin: string | undefined;
}

/**
 * Where the web app (and its `/shared/<token>` page) lives: `EXPO_PUBLIC_WEB_URL` if set;
 * otherwise, on the web, the page's own origin; on phones, the API URL without its `/api`
 * suffix (infra/prod serves the web app and `/api` on one origin).
 */
export function resolveWebOrigin({ webUrl, apiUrl, os, pageOrigin }: WebOriginInput): string {
  if (webUrl) return webUrl.replace(/\/+$/, '');
  if (os === 'web' && pageOrigin) return pageOrigin;
  return apiUrl.replace(/\/+$/, '').replace(/\/api$/, '');
}

const webOrigin = () =>
  resolveWebOrigin({
    webUrl: process.env.EXPO_PUBLIC_WEB_URL,
    apiUrl: apiBaseUrl,
    os: Platform.OS,
    pageOrigin: typeof window !== 'undefined' ? window.location?.origin : undefined,
  });

/** The public read-only link for a share token. */
export const sharedListUrl = (token: string, origin = webOrigin()) =>
  `${origin}/shared/${encodeURIComponent(token)}`;

async function call(method: 'PUT' | 'DELETE', serverId: string): Promise<Response> {
  const path = `/lists/${encodeURIComponent(serverId)}/share`;
  let res: Response;
  try {
    res = await sessionFetch(`${apiBaseUrl}${path}`, {
      method,
      headers: { accept: 'application/json' },
    });
  } catch (cause) {
    throw new ApiError(`Network error for ${path}`, undefined, { cause });
  }
  if (!res.ok) throw new ApiError(`${path} answered ${res.status}`, res.status);
  return res;
}

/** Share a synced list by link (`PUT /lists/{id}/share`); returns the link. */
export async function shareList(serverId: string): Promise<string> {
  const res = await call('PUT', serverId);
  const { token } = ListShareSchema.parse(await res.json());
  return sharedListUrl(token);
}

/** Revoke a list's link (`DELETE /lists/{id}/share`); the old link stops working at once. */
export async function stopSharing(serverId: string): Promise<void> {
  await call('DELETE', serverId);
}

/**
 * Hand the link to the reader: the system share sheet on phones, the clipboard on the web.
 * Returns how it was handed over, or 'shown' when the web has no clipboard access (the
 * screen shows the link for the reader to copy).
 */
export async function deliverLink(
  url: string,
  title: string,
): Promise<'shared' | 'copied' | 'shown'> {
  try {
    if (Platform.OS === 'web') {
      await navigator.clipboard.writeText(url);
      return 'copied';
    }
    // iOS shares `url` as a link; Android only reads `message`.
    await Share.share(Platform.OS === 'ios' ? { url, title } : { message: url, title });
    return 'shared';
  } catch {
    return 'shown';
  }
}
