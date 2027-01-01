import { CLIENT_ID_HEADER } from '@unbiased/shared';
import { Directory } from 'expo-file-system';
import { fireEvent, renderRouter, screen, waitFor } from 'expo-router/testing-library';

import { apiBaseUrl } from '@/api/client';
import { resetClientId, setDeviceCounted, withClientId } from '@/api/clientId';
import RootLayout from '@/app/_layout';
import KvkkScreen from '@/app/kvkk';
import PrivacyScreen from '@/app/privacy';
import SettingsScreen from '@/app/(tabs)/settings';
import SignInScreen from '@/app/sign-in';
import { resources } from '@/i18n';
import { fakeAuth } from '@/test-utils/fakeAuth';

// A Turkish reader (KVKK applies), so every string must come out in Turkish.
jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'tr', languageTag: 'tr-TR', regionCode: 'TR' }],
}));

// The folder picker and the file written into the chosen folder.
const mockWrite = jest.fn(async (_text: string) => {});
const mockCreateFile = jest.fn((_name: string, _type: string | null) => ({ write: mockWrite }));
jest.mock('expo-file-system', () => ({
  ...jest.requireActual('expo-file-system'),
  Directory: { pickDirectoryAsync: jest.fn() },
}));
const pickDirectory = jest.mocked(Directory.pickDirectoryAsync);

const routes = {
  _layout: RootLayout,
  settings: SettingsScreen,
  'sign-in': SignInScreen,
  privacy: PrivacyScreen,
  kvkk: KvkkScreen,
};
const tr = resources.tr;
const EXPORT = JSON.stringify({ exportedAt: '2026-12-16T00:00:00.000Z', lists: [] });

const respond = (body: unknown, status = 200) =>
  ({
    ok: status < 400,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  }) as Response;

/**
 * The API: `/me/export` and `DELETE /me` answer as given; `/me/usage` only when
 * `storeSubscription` is given; settings and the rest answer empty.
 */
function mockApi({
  exportStatus = 200,
  deleteStatus = 204,
  storeSubscription,
}: { exportStatus?: number; deleteStatus?: number; storeSubscription?: boolean } = {}) {
  const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url, 'http://test.invalid').pathname;
    if (path.endsWith('/me/usage') && storeSubscription !== undefined) {
      return respond({
        plan: { id: 'gold', snippetWordsPerMonth: 1000, customSources: 0, allSources: true },
        snippetWords: { used: 0, limit: 1000, resetsAt: '2027-01-01T00:00:00.000Z' },
        customSources: { used: 0, limit: 0 },
        storeSubscription,
      });
    }
    if (path.endsWith('/me/export')) return respond(EXPORT, exportStatus);
    if (path.endsWith('/me') && init?.method === 'DELETE') return respond(null, deleteStatus);
    if (path.endsWith('/me/settings')) {
      return respond({ sources: null, axes: null, savedFeeds: null });
    }
    if (path.endsWith('/auth/providers')) {
      return respond({ emailLink: true, apple: false, google: false });
    }
    return respond({ sources: [], axes: [] });
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

const callsTo = (fetchMock: jest.Mock, path: string) =>
  fetchMock.mock.calls.filter(([url]) => new URL(url, 'http://test.invalid').pathname === path);

beforeEach(() => {
  pickDirectory.mockReset();
  mockWrite.mockClear();
  mockCreateFile.mockClear();
});

async function openSettingsSignedIn() {
  fakeAuth.signIn('okur@example.org');
  await renderRouter(routes, { initialUrl: '/settings' });
  await screen.findByText(tr.auth.signedInAs.replace('{{email}}', 'okur@example.org'));
}

describe('download my data', () => {
  it('saves the JSON from GET /me/export into the folder the reader picks', async () => {
    const fetchMock = mockApi();
    pickDirectory.mockResolvedValue({
      list: () => [],
      createFile: mockCreateFile,
    } as unknown as Directory);
    await openSettingsSignedIn();

    await fireEvent.press(screen.getByText(tr.auth.export));

    expect(await screen.findByText(tr.auth.exported)).toBeOnTheScreen();
    expect(callsTo(fetchMock, '/me/export')).toHaveLength(1);
    expect(mockCreateFile).toHaveBeenCalledWith(
      expect.stringMatching(/^unbiased-account-\d{4}-\d{2}-\d{2}-\d{6}\.json$/),
      'application/json',
    );
    expect(mockWrite).toHaveBeenCalledWith(EXPORT);
  });

  it('says nothing when the reader closes the folder picker', async () => {
    mockApi();
    pickDirectory.mockRejectedValue(new Error('cancelled'));
    await openSettingsSignedIn();

    await fireEvent.press(screen.getByText(tr.auth.export));

    await waitFor(() => expect(pickDirectory).toHaveBeenCalled());
    expect(screen.getByText(tr.auth.export)).toBeOnTheScreen();
    expect(screen.queryByText(tr.auth.exported)).toBeNull();
    expect(screen.queryByText(tr.auth.exportError)).toBeNull();
  });

  it('shows an error when the API fails', async () => {
    mockApi({ exportStatus: 503 });
    await openSettingsSignedIn();

    await fireEvent.press(screen.getByText(tr.auth.export));

    expect(await screen.findByText(tr.auth.exportError)).toBeOnTheScreen();
    expect(pickDirectory).not.toHaveBeenCalled();
  });
});

describe('delete my account', () => {
  it('asks first, then sends DELETE /me with confirm and signs the reader out', async () => {
    const fetchMock = mockApi();
    await openSettingsSignedIn();

    await fireEvent.press(screen.getByText(tr.auth.delete));
    expect(screen.getByText(tr.auth.deleteConfirm)).toBeOnTheScreen();
    expect(callsTo(fetchMock, '/me')).toHaveLength(0);

    await fireEvent.press(screen.getByText(tr.auth.deleteForGood));

    expect(await screen.findByText(tr.auth.deleted)).toBeOnTheScreen();
    const deletes = callsTo(fetchMock, '/me') as [string, RequestInit][];
    expect(deletes).toHaveLength(1);
    const [url, init] = deletes[0]!;
    expect(url).toBe(`${apiBaseUrl}/me`);
    expect(init.method).toBe('DELETE');
    expect(JSON.parse(init.body as string)).toEqual({ confirm: true });
    expect(fakeAuth.signOut).toHaveBeenCalled();
    expect(screen.getByText(tr.auth.signIn)).toBeOnTheScreen();
  });

  it('does nothing when the reader cancels', async () => {
    const fetchMock = mockApi();
    await openSettingsSignedIn();

    await fireEvent.press(screen.getByText(tr.auth.delete));
    await fireEvent.press(screen.getByText(tr.auth.cancel));

    expect(screen.queryByText(tr.auth.deleteConfirm)).toBeNull();
    expect(callsTo(fetchMock, '/me')).toHaveLength(0);
    expect(fakeAuth.signOut).not.toHaveBeenCalled();
  });

  it('warns that deleting does not cancel a store subscription', async () => {
    mockApi({ storeSubscription: true });
    await openSettingsSignedIn();

    await fireEvent.press(screen.getByText(tr.auth.delete));

    expect(await screen.findByText(tr.auth.deleteStoreWarning)).toBeOnTheScreen();
    expect(screen.getByRole('alert')).toHaveTextContent(tr.auth.deleteStoreWarning);
    expect(screen.queryByText(tr.auth.deleteStoreNote)).toBeNull();
  });

  it('still mentions store subscriptions when the plan could not be loaded', async () => {
    // No `storeSubscription`: GET /me/usage gets an answer that isn't usage.
    mockApi();
    await openSettingsSignedIn();

    await fireEvent.press(screen.getByText(tr.auth.delete));

    expect(screen.getByText(tr.auth.deleteConfirm)).toBeOnTheScreen();
    expect(screen.getByText(tr.auth.deleteStoreNote)).toBeOnTheScreen();
    expect(screen.queryByText(tr.auth.deleteStoreWarning)).toBeNull();
  });

  it('gives no store warning for a plan that is not from the store', async () => {
    const fetchMock = mockApi({ storeSubscription: false });
    await openSettingsSignedIn();
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/me/usage'))).toBe(true),
    );

    await fireEvent.press(screen.getByText(tr.auth.delete));

    expect(screen.getByText(tr.auth.deleteConfirm)).toBeOnTheScreen();
    // Once the plan is known, no general store note either.
    await waitFor(() => expect(screen.queryByText(tr.auth.deleteStoreNote)).toBeNull());
    expect(screen.queryByText(tr.auth.deleteStoreWarning)).toBeNull();
  });

  it('keeps the reader signed in when the API fails', async () => {
    mockApi({ deleteStatus: 503 });
    await openSettingsSignedIn();

    await fireEvent.press(screen.getByText(tr.auth.delete));
    await fireEvent.press(screen.getByText(tr.auth.deleteForGood));

    expect(await screen.findByText(tr.auth.deleteError)).toBeOnTheScreen();
    expect(fakeAuth.signOut).not.toHaveBeenCalled();
  });
});

describe('privacy pages', () => {
  it.each(['en', 'tr'] as const)(
    'names Cloudflare Web Analytics in both notices (%s)',
    (locale) => {
      const { policy, kvkk } = resources[locale].privacy;
      for (const doc of [policy, kvkk]) {
        expect(doc.map((section) => section.body).join('\n')).toContain('Cloudflare Web Analytics');
      }
    },
  );

  it.each([
    ['en', 'The usage count switch in Settings does not turn this off'],
    ['tr', "Ayarlar'daki kullanım sayısı seçeneği bunu kapatmaz"],
  ] as const)(
    'says the usage count switch does not turn off Cloudflare Web Analytics (%s)',
    (locale, sentence) => {
      const body = resources[locale].privacy.policy.map((section) => section.body).join('\n');
      expect(body).toContain(sentence);
    },
  );

  it('opens the policy in Turkish from settings and links to the KVKK notice', async () => {
    mockApi();
    await renderRouter(routes, { initialUrl: '/settings' });

    await fireEvent.press(await screen.findByText(tr.privacy.link));

    for (const section of tr.privacy.policy) {
      expect(await screen.findByText(section.title)).toBeOnTheScreen();
    }
    await fireEvent.press(screen.getByText(tr.privacy.kvkkLink));
    for (const section of tr.privacy.kvkk) {
      expect(await screen.findByText(section.title)).toBeOnTheScreen();
    }
  });

  it('is linked from sign-in', async () => {
    mockApi();
    await renderRouter(routes, { initialUrl: '/sign-in' });

    await fireEvent.press(await screen.findByText(tr.privacy.link));

    expect(await screen.findByText(tr.privacy.policy[0]!.title)).toBeOnTheScreen();
  });
});

describe('usage count opt-out', () => {
  afterEach(resetClientId);

  it('stops sending the install id when turned off, and starts a new one when back on', async () => {
    const inner = jest.fn(async () => respond({}));
    const wrapped = withClientId(() => inner as unknown as typeof fetch);
    const sentIds = () =>
      (inner.mock.calls as unknown as [string, RequestInit?][]).map(([, init]) =>
        new Headers(init?.headers).get(CLIENT_ID_HEADER),
      );

    await wrapped(`${apiBaseUrl}/feed`);
    await setDeviceCounted(false);
    await wrapped(`${apiBaseUrl}/feed`);
    await setDeviceCounted(true);
    await wrapped(`${apiBaseUrl}/feed`);

    const [before, off, after] = sentIds();
    expect(before).toMatch(/^[0-9a-f-]{36}$/);
    expect(off).toBeNull();
    expect(after).toMatch(/^[0-9a-f-]{36}$/);
    expect(after).not.toBe(before);
  });

  it('has a switch in settings', async () => {
    mockApi();
    await renderRouter(routes, { initialUrl: '/settings' });

    const toggle = await screen.findByLabelText(tr.privacy.countDevice);
    await waitFor(() => expect(toggle.props.disabled).toBeFalsy());
    expect(toggle.props.value).toBe(true);
  });
});
