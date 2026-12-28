// In-app feedback (#897): POST /feedback, signed in or not. The session goes with it, so a
// signed-in reader's message is linked to their account (and deleted with it).
import type { FeedbackInput, FeedbackPlatform } from '@unbiased/shared';
import Constants from 'expo-constants';
import { Platform } from 'react-native';

import { apiBaseUrl } from '@/api/client';
import { sessionFetch } from '@/settings/api';

/** How a send ended; each has its own message in the form. */
export type FeedbackResult = 'sent' | 'tooLong' | 'rateLimited' | 'error';

/** The app version from app.json, e.g. `1.4.0`. */
export function appVersion(): string {
  return Constants.expoConfig?.version || 'unknown';
}

/** The platforms the API accepts; anything else (e.g. a desktop shell) counts as web. */
export function feedbackPlatform(os: string = Platform.OS): FeedbackPlatform {
  return os === 'ios' || os === 'android' ? os : 'web';
}

/**
 * A 400 is about length only when every issue is on `text`: the form already stops empty
 * text, so that leaves "too long". Any other 400 (e.g. an unknown platform) is a plain error.
 */
async function isTextTooLong(response: Response): Promise<boolean> {
  const body: unknown = await response.json().catch(() => null);
  const issues = (body as { issues?: unknown } | null)?.issues;
  if (!Array.isArray(issues) || issues.length === 0) return false;
  return issues.every((issue) => {
    const path = (issue as { path?: unknown } | null)?.path;
    return Array.isArray(path) && path.length === 1 && path[0] === 'text';
  });
}

/** Sends one message. 413 and a 400 about the text mean too long. */
export async function sendFeedback(input: FeedbackInput): Promise<FeedbackResult> {
  let response: Response;
  try {
    response = await sessionFetch(`${apiBaseUrl.replace(/\/+$/, '')}/feedback`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
  } catch {
    return 'error';
  }
  if (response.ok) return 'sent';
  if (response.status === 413) return 'tooLong';
  if (response.status === 400) return (await isTextTooLong(response)) ? 'tooLong' : 'error';
  if (response.status === 429) return 'rateLimited';
  return 'error';
}
