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

/** Sends one message. 400 and 413 mean too long (the form already stops empty text). */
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
  if (response.status === 400 || response.status === 413) return 'tooLong';
  if (response.status === 429) return 'rateLimited';
  return 'error';
}
