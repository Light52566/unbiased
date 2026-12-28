import { FEEDBACK_MAX_LENGTH } from '@unbiased/shared';
import { fireEvent, renderRouter, screen, waitFor } from 'expo-router/testing-library';

import { apiBaseUrl } from '@/api/client';
import RootLayout from '@/app/_layout';
import SettingsScreen from '@/app/(tabs)/settings';
import { feedbackPlatform } from '@/feedback/api';
import { resources } from '@/i18n';
import { fakeAuth } from '@/test-utils/fakeAuth';

// A Turkish reader, so the form's strings and the language sent come out in Turkish.
jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'tr', languageTag: 'tr-TR', regionCode: 'TR' }],
}));

// The version a release build reads from app.json (Jest has no app config).
jest.mock('@/feedback/api', () => ({
  ...jest.requireActual('@/feedback/api'),
  appVersion: () => '1.4.0',
}));

const routes = { _layout: RootLayout, settings: SettingsScreen };
const tr = resources.tr.feedback;
const FEEDBACK_URL = `${apiBaseUrl}/feedback`;

const respond = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as Response;

/** POST /feedback answers `status` (with `body` when given); settings and the rest answer empty. */
function mockApi(status = 204, body: unknown = { error: 'x', message: 'x' }) {
  const fetchMock = jest.fn(async (url: string) => {
    if (url === FEEDBACK_URL) {
      return status === 204 ? respond(null, 204) : respond(body, status);
    }
    if (url.endsWith('/me/settings'))
      return respond({ sources: null, axes: null, savedFeeds: null });
    return respond({ sources: [], axes: [] });
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

const feedbackCalls = (fetchMock: jest.Mock) =>
  fetchMock.mock.calls.filter(([url]) => url === FEEDBACK_URL);

async function write(text: string) {
  await renderRouter(routes, { initialUrl: '/settings' });
  await fireEvent.changeText(await screen.findByLabelText(tr.label), text);
}

const sendButton = () => screen.getByRole('button', { name: tr.send });

describe('feedback form in settings', () => {
  it('sends the text, app version, platform and language without an account', async () => {
    const fetchMock = mockApi();
    await write('  Akış çok güzel, ama karanlık mod?  ');
    await fireEvent.press(sendButton());

    expect(await screen.findByText(tr.sent)).toBeTruthy();
    const [[, init]] = feedbackCalls(fetchMock);
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      text: 'Akış çok güzel, ama karanlık mod?',
      appVersion: '1.4.0',
      platform: 'ios',
      language: 'tr',
    });
    expect((init.headers as Record<string, string>).cookie).toBeUndefined();
    // The box is cleared for the next message.
    expect(screen.getByLabelText(tr.label).props.value).toBe('');
  });

  it("sends a signed-in reader's session so the message is linked to the account", async () => {
    fakeAuth.signIn('okur@example.org');
    const fetchMock = mockApi();
    await write('Kaynak listesine bir gazete ekleyin');
    await fireEvent.press(sendButton());

    expect(await screen.findByText(tr.sent)).toBeTruthy();
    const [[, init]] = feedbackCalls(fetchMock);
    expect((init.headers as Record<string, string>).cookie).toBe('better-auth.session_token=test');
  });

  it('says when the text is too long and does not send it', async () => {
    const fetchMock = mockApi();
    await write('a'.repeat(FEEDBACK_MAX_LENGTH + 1));

    const tooLong = tr.tooLong.replace('{{max}}', String(FEEDBACK_MAX_LENGTH));
    expect(screen.getByText(tooLong)).toBeTruthy();
    expect(sendButton().props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(sendButton());
    expect(feedbackCalls(fetchMock)).toHaveLength(0);
  });

  it('shows the too-long message when the API turns the body down', async () => {
    mockApi(413);
    await write('Uzun bir mesaj');
    await fireEvent.press(sendButton());

    const tooLong = tr.tooLong.replace('{{max}}', String(FEEDBACK_MAX_LENGTH));
    expect(await screen.findByText(tooLong)).toBeTruthy();
  });

  it('shows the too-long message for a 400 about the text', async () => {
    mockApi(400, {
      error: 'invalid_request',
      message: 'Invalid request',
      issues: [{ path: ['text'], message: 'Too big' }],
    });
    await write('Uzun bir mesaj');
    await fireEvent.press(sendButton());

    const tooLong = tr.tooLong.replace('{{max}}', String(FEEDBACK_MAX_LENGTH));
    expect(await screen.findByText(tooLong)).toBeTruthy();
  });

  it.each([
    [
      'another field',
      {
        error: 'invalid_request',
        message: 'Invalid request',
        issues: [{ path: ['platform'], message: 'Invalid option' }],
      },
    ],
    ['no issues', { error: 'invalid_request', message: 'Invalid request' }],
    ['a body that is not JSON', null],
  ])('shows the generic error for a 400 about %s', async (_, body) => {
    mockApi(400, body);
    await write('Bir mesaj');
    await fireEvent.press(sendButton());

    expect(await screen.findByText(tr.error)).toBeTruthy();
    const tooLong = tr.tooLong.replace('{{max}}', String(FEEDBACK_MAX_LENGTH));
    expect(screen.queryByText(tooLong)).toBeNull();
  });

  it('says to try later when rate limited, and keeps the text', async () => {
    mockApi(429);
    await write('Bir mesaj daha');
    await fireEvent.press(sendButton());

    expect(await screen.findByText(tr.rateLimited)).toBeTruthy();
    expect(screen.getByLabelText(tr.label).props.value).toBe('Bir mesaj daha');
  });

  it('shows an error when the network fails', async () => {
    const fetchMock = mockApi();
    fetchMock.mockImplementation(async (url: string) => {
      if (url === FEEDBACK_URL) throw new TypeError('Network request failed');
      return respond({ sources: [], axes: [] });
    });
    await write('Merhaba');
    await fireEvent.press(sendButton());

    expect(await screen.findByText(tr.error)).toBeTruthy();
  });

  it('cannot send an empty message', async () => {
    const fetchMock = mockApi();
    await write('   ');
    await waitFor(() => expect(sendButton().props.accessibilityState.disabled).toBe(true));
    expect(feedbackCalls(fetchMock)).toHaveLength(0);
  });
});

describe('feedbackPlatform', () => {
  it('passes iOS and Android through and counts anything else as web', () => {
    expect(feedbackPlatform('ios')).toBe('ios');
    expect(feedbackPlatform('android')).toBe('android');
    expect(feedbackPlatform('web')).toBe('web');
    expect(feedbackPlatform('macos')).toBe('web');
  });
});
