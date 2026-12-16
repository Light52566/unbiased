// Install id renewal (#732): an id older than 13 months is replaced on the next launch and
// never sent again; the opt-out is left alone. The device file is an in-memory stand-in and
// the clock is faked with a Date.now spy.
import { CLIENT_ID_HEADER } from '@unbiased/shared';

import type * as ClientId from '@/api/clientId';
import { resources } from '@/i18n';

// setup.ts has already loaded clientId with the real file module, so load a fresh copy that
// sees the mock below.
let clientIdModule!: typeof ClientId;
beforeAll(() => {
  jest.isolateModules(() => {
    clientIdModule = jest.requireActual<typeof ClientId>('@/api/clientId');
  });
});
const resetClientId = () => clientIdModule.resetClientId();
const setDeviceCounted = (counted: boolean) => clientIdModule.setDeviceCounted(counted);
const withClientId = (fetchFn: () => typeof fetch) => clientIdModule.withClientId(fetchFn);
const DAY = 24 * 60 * 60 * 1000;
const MAX_AGE_MS = 390 * DAY;

const mockFiles = new Map<string, string>();
jest.mock('expo-file-system', () => ({
  Paths: { document: 'doc' },
  File: class {
    readonly name: string;
    constructor(_dir: string, fileName: string) {
      this.name = fileName;
    }
    get exists() {
      return mockFiles.has(this.name);
    }
    create() {
      mockFiles.set(this.name, '');
    }
    async text() {
      return mockFiles.get(this.name) ?? '';
    }
    async write(text: string) {
      mockFiles.set(this.name, text);
    }
  },
}));

const START = Date.UTC(2026, 11, 16);
let now = START;

/** One app launch: forget the id held in memory, then make a /feed request. */
async function launch(): Promise<string | null> {
  resetClientId();
  const inner = jest.fn(async (_input: unknown, _init?: RequestInit) => new Response('{}'));
  await withClientId(() => inner as unknown as typeof fetch)('https://api.test/feed');
  return new Headers(inner.mock.calls[0]![1]?.headers).get(CLIENT_ID_HEADER);
}

beforeEach(() => {
  mockFiles.clear();
  now = START;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => {
  resetClientId();
  jest.restoreAllMocks();
});

describe('install id renewal', () => {
  it('keeps the same id while it is younger than 13 months', async () => {
    const first = await launch();
    now = START + 365 * DAY;
    const later = await launch();
    now = START + MAX_AGE_MS - 1;
    const last = await launch();

    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(later).toBe(first);
    expect(last).toBe(first);
  });

  it('replaces an id older than 13 months on the next launch and never sends it again', async () => {
    const old = await launch();
    now = START + 13 * 31 * DAY;
    const renewed = await launch();
    now += 30 * DAY;
    const after = await launch();

    expect(renewed).toMatch(/^[0-9a-f-]{36}$/);
    expect(renewed).not.toBe(old);
    expect(after).toBe(renewed);
    expect([...mockFiles.values()].join()).not.toContain(old);
  });

  it('starts the 13 months again when counting is turned back on', async () => {
    await launch();
    now = START + 300 * DAY;
    await setDeviceCounted(false);
    await setDeviceCounted(true);
    const restarted = await launch();
    now = START + MAX_AGE_MS + DAY; // past the first id's age, not the new one's
    expect(await launch()).toBe(restarted);
  });

  it('replaces a legacy id stored without a creation time', async () => {
    const legacy = '0b9d2f6e-3c4a-4d1b-9e8f-112233445566';
    mockFiles.set('unbiased.client-id.v1', legacy);

    const id = await launch();

    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(id).not.toBe(legacy);
  });

  it('is stated in the privacy policy in every language', () => {
    const policy = (lang: 'en' | 'tr') =>
      resources[lang].privacy.policy.map((section) => section.body).join('\n');
    expect(policy('en')).toContain('every 13 months');
    expect(policy('tr')).toContain('13 ayda bir');
  });

  it('leaves counting off when the id would have expired', async () => {
    await launch();
    await setDeviceCounted(false);
    now = START + 2 * MAX_AGE_MS;

    expect(await launch()).toBeNull();
    expect(mockFiles.get('unbiased.client-id.v1')).toBe('off');
  });
});
