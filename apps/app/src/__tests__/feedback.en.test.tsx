import { FEEDBACK_MAX_LENGTH } from '@unbiased/shared';
import { fireEvent, renderRouter, screen } from 'expo-router/testing-library';

import { apiBaseUrl } from '@/api/client';
import RootLayout from '@/app/_layout';
import SettingsScreen from '@/app/(tabs)/settings';
import { resources } from '@/i18n';

// An English reader; feedback.test.tsx covers the same form in Turkish.
jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US', regionCode: 'US' }],
}));

const routes = { _layout: RootLayout, settings: SettingsScreen };
const en = resources.en.feedback;
const FEEDBACK_URL = `${apiBaseUrl}/feedback`;
const tooLong = en.tooLong.replace('{{max}}', String(FEEDBACK_MAX_LENGTH));

const respond = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as Response;

function mockFeedback400(issuePath: string) {
  global.fetch = jest.fn(async (url: string) => {
    if (url === FEEDBACK_URL) {
      return respond(
        {
          error: 'invalid_request',
          message: 'Invalid request',
          issues: [{ path: [issuePath], message: 'Invalid' }],
        },
        400,
      );
    }
    if (url.endsWith('/me/settings'))
      return respond({ sources: null, axes: null, savedFeeds: null });
    return respond({ sources: [], axes: [] });
  }) as unknown as typeof fetch;
}

async function send(text: string) {
  await renderRouter(routes, { initialUrl: '/settings' });
  await fireEvent.changeText(await screen.findByLabelText(en.label), text);
  await fireEvent.press(screen.getByRole('button', { name: en.send }));
}

describe('feedback form 400s in English', () => {
  it('shows the too-long message when the issue is on the text', async () => {
    mockFeedback400('text');
    await send('A long message');
    expect(await screen.findByText(tooLong)).toBeTruthy();
  });

  it('shows the generic error when the issue is on another field', async () => {
    mockFeedback400('platform');
    await send('Dark mode, please');
    expect(await screen.findByText(en.error)).toBeTruthy();
    expect(screen.queryByText(tooLong)).toBeNull();
  });
});
