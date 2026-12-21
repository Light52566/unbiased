// The reader's own account (#63): download everything stored about them, or erase it.
import { ApiError } from '@unbiased/shared';

import { apiBaseUrl } from '@/api/client';
import { sessionFetch } from '@/settings/api';

const root = apiBaseUrl.replace(/\/+$/, '');

async function call(path: string, init: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await sessionFetch(`${root}${path}`, init);
  } catch (cause) {
    throw new ApiError(`Network error for ${path}`, undefined, { cause });
  }
  if (!response.ok) throw new ApiError(`${path} answered ${response.status}`, response.status);
  return response;
}

/** `GET /me/export`: the reader's data as the JSON text the API sent, ready to save as is. */
export async function exportAccount(): Promise<string> {
  const response = await call('/me/export', { headers: { accept: 'application/json' } });
  return response.text();
}

/** `DELETE /me`: erase the account and everything linked to it, for good. */
export async function deleteAccount(): Promise<void> {
  await call('/me', {
    method: 'DELETE',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
}

/**
 * File name for the export, with the UTC date and time (to the second) so repeated
 * downloads, even on the same day, don't collide: `unbiased-account-2026-12-21-221530.json`.
 */
export function exportFileName(now = new Date()): string {
  const iso = now.toISOString();
  const time = iso.slice(11, 19).replaceAll(':', '');
  return `unbiased-account-${iso.slice(0, 10)}-${time}.json`;
}
